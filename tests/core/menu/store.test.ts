import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readSettings,
  settingsFilePath,
  writeSetting,
} from "../../../src/core/menu/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-store-"));
  tempDirs.push(dir);
  return dir;
}

/** Writes `contents` at `filePath`, creating the settings directory first. */
function seedFile(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, "utf8");
}

/**
 * Whether chmod can actually deny this process a read — false for root and on
 * platforms without POSIX permissions, where the unreadable-file tests cannot
 * be set up.
 */
function probeReadDenial(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "menu-store-probe-"));
  try {
    const probe = path.join(dir, "probe");
    fs.writeFileSync(probe, "probe", "utf8");
    fs.chmodSync(probe, 0o000);
    try {
      fs.readFileSync(probe, "utf8");
      return false;
    } catch {
      return true;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const readsCanBeDenied = probeReadDenial();

/** A seeded settings file the current process is not allowed to read. */
function seedUnreadableFile(filePath: string, contents: string): void {
  seedFile(filePath, contents);
  fs.chmodSync(filePath, 0o000);
}

/** Own-property value, read without going through the `__proto__` accessor. */
function ownValue(record: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("settingsFilePath", () => {
  it("anchors the file at <cwd>/.pi/settings and appends .json", () => {
    expect(settingsFilePath("/some/project", "prefs")).toBe(
      path.join("/some/project", ".pi", "settings", "prefs.json"),
    );
  });

  it("does not double the extension on a name that already ends in .json", () => {
    expect(settingsFilePath("/some/project", "prefs.json")).toBe(
      path.join("/some/project", ".pi", "settings", "prefs.json"),
    );
  });

  it.each(["a/b", "a\\b", ".hidden", "../evil", "", "-lead", "sp ace"])(
    "throws on the invalid name %j instead of sanitizing it",
    (name) => {
      expect(() => settingsFilePath("/some/project", name)).toThrow(
        /invalid settings file name/,
      );
    },
  );

  it("resolves under the given directory instead of the cwd", () => {
    expect(
      settingsFilePath("/some/project", "prefs", "/elsewhere/configs"),
    ).toBe(path.join("/elsewhere/configs", "prefs.json"));
  });

  it("validates the name the same way under a custom directory", () => {
    expect(() =>
      settingsFilePath("/some/project", "../evil", "/elsewhere/configs"),
    ).toThrow(/invalid settings file name/);
  });
});

describe("readSettings", () => {
  it("returns {} for a missing file", () => {
    const tmp = makeTempDir();

    expect(readSettings(settingsFilePath(tmp, "prefs"))).toEqual({});
  });

  it.each(["{not json", "[1,2]", "null", '"a string"'])(
    "returns {} for the non-object file contents %j",
    (contents) => {
      const tmp = makeTempDir();
      const file = settingsFilePath(tmp, "prefs");
      seedFile(file, contents);

      expect(readSettings(file)).toEqual({});
    },
  );

  it('keeps a stored "__proto__" key as an own entry', () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");
    seedFile(file, '{"__proto__":"kept","a":"x"}');

    const settings = readSettings(file);

    expect(ownValue(settings, "__proto__")).toBe("kept");
    expect(settings.a).toBe("x");
  });

  it("returns {} when a path component is a file rather than a directory", () => {
    const tmp = makeTempDir();
    fs.writeFileSync(path.join(tmp, ".pi"), "not a dir", "utf8");

    expect(readSettings(settingsFilePath(tmp, "prefs"))).toEqual({});
  });

  it.skipIf(!readsCanBeDenied)(
    "throws instead of reading an existing but unreadable file as empty",
    () => {
      const tmp = makeTempDir();
      const file = settingsFilePath(tmp, "prefs");
      seedUnreadableFile(file, '{"theme":"dark"}');

      expect(() => readSettings(file)).toThrow(/EACCES|EPERM/);

      fs.chmodSync(file, 0o600);
    },
  );

  it("drops non-string values", () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");
    seedFile(file, '{"a":"x","b":1,"c":true,"d":{"e":"y"},"f":null}');

    expect(readSettings(file)).toEqual({ a: "x" });
  });
});

describe("writeSetting", () => {
  it("round-trips a value, creating .pi/settings on first write", () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");

    writeSetting(file, "theme", "dark");

    expect(fs.existsSync(path.join(tmp, ".pi", "settings"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      theme: "dark",
    });
    expect(readSettings(file)).toEqual({ theme: "dark" });
  });

  it("creates a custom directory on first write and reads back from it", () => {
    const tmp = makeTempDir();
    const directory = path.join(tmp, "shared", "configs");
    const file = settingsFilePath(
      path.join(tmp, "unrelated"),
      "prefs",
      directory,
    );

    writeSetting(file, "theme", "dark");

    expect(file).toBe(path.join(directory, "prefs.json"));
    expect(fs.existsSync(path.join(tmp, "unrelated"))).toBe(false);
    expect(readSettings(file)).toEqual({ theme: "dark" });
  });

  it("preserves keys the current declaration does not know", () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");
    seedFile(file, '{"unknown":"kept","target":"old"}');

    writeSetting(file, "target", "new");

    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      unknown: "kept",
      target: "new",
    });
  });

  it('round-trips a "__proto__" key instead of swallowing it', () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");
    seedFile(file, '{"__proto__":"old","other":"kept"}');

    writeSetting(file, "__proto__", "new");

    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(ownValue(onDisk, "__proto__")).toBe("new");
    expect(onDisk.other).toBe("kept");
    expect(ownValue(readSettings(file), "__proto__")).toBe("new");
  });

  it('writes a "__proto__" key into a file that does not have one', () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");

    writeSetting(file, "__proto__", "written");

    expect(ownValue(readSettings(file), "__proto__")).toBe("written");
  });

  it("replaces the file by rename instead of truncating it in place", () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");
    writeSetting(file, "theme", "dark");

    // A reader that opened the file before the rewrite keeps seeing the whole
    // previous version, so no reader can observe a truncated settings file.
    const openedBefore = fs.openSync(file, "r");
    writeSetting(file, "theme", "light");
    const heldContents = fs.readFileSync(openedBefore, "utf8");
    fs.closeSync(openedBefore);

    expect(JSON.parse(heldContents)).toEqual({ theme: "dark" });
  });

  it("leaves no temporary files behind in the settings directory", () => {
    const tmp = makeTempDir();
    const file = settingsFilePath(tmp, "prefs");

    writeSetting(file, "theme", "dark");
    writeSetting(file, "density", "compact");

    expect(fs.readdirSync(path.dirname(file))).toEqual(["prefs.json"]);
  });

  it.skipIf(!readsCanBeDenied)(
    "throws and keeps the file when the existing settings cannot be read",
    () => {
      const tmp = makeTempDir();
      const file = settingsFilePath(tmp, "prefs");
      seedUnreadableFile(file, '{"unknown":"kept","theme":"dark"}');

      // Swallowing the read error would rewrite the file with only "theme",
      // silently dropping settings this process was never able to see.
      expect(() => writeSetting(file, "theme", "light")).toThrow(
        /EACCES|EPERM/,
      );

      fs.chmodSync(file, 0o600);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
        unknown: "kept",
        theme: "dark",
      });
      expect(fs.readdirSync(path.dirname(file))).toEqual(["prefs.json"]);
    },
  );

  it("throws when the settings directory cannot be created", () => {
    const tmp = makeTempDir();
    // A plain file where `.pi/` must be a directory: mkdirSync fails ENOTDIR.
    fs.writeFileSync(path.join(tmp, ".pi"), "not a dir", "utf8");

    expect(() =>
      writeSetting(settingsFilePath(tmp, "prefs"), "k", "v"),
    ).toThrow(/ENOTDIR|EEXIST|ENOENT/);
  });
});
