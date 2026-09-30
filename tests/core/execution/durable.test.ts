import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AppendIo,
  appendWith,
  durableAppend,
  readDurableLines,
  syncDirectory,
} from "../../../src/core/execution/durable.ts";

const directories: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-durable-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

/** Real I/O whose `call` fails the first `times` times it is used. */
function failing(call: keyof AppendIo, times = 1): AppendIo {
  let left = times;
  const real: AppendIo = {
    write: (fd, data) => fs.writeFileSync(fd, data),
    fsync: (fd) => fs.fsyncSync(fd),
    syncDirectory,
  };
  const fail = () => {
    if (left > 0) {
      left--;
      throw new Error(`${call} failed`);
    }
  };
  return {
    write: (fd, data) => {
      if (call === "write") fail();
      real.write(fd, data);
    },
    fsync: (fd) => {
      if (call === "fsync") fail();
      real.fsync(fd);
    },
    syncDirectory: (dir) => {
      if (call === "syncDirectory") fail();
      real.syncDirectory(dir);
    },
  };
}

/** Writes that land partly before failing, as a torn append would. */
function tornWrite(): AppendIo {
  let torn = false;
  return {
    write: (fd, data) => {
      if (!torn) {
        torn = true;
        fs.writeFileSync(fd, data.subarray(0, 3));
        throw new Error("write failed");
      }
      fs.writeFileSync(fd, data);
    },
    fsync: (fd) => fs.fsyncSync(fd),
    syncDirectory,
  };
}

describe("durableAppend rollback", () => {
  for (const [name, io] of [
    ["a torn write", tornWrite],
    ["a failed file fsync", () => failing("fsync")],
    ["a failed directory fsync", () => failing("syncDirectory")],
  ] as const) {
    it(`${name} leaves the file byte-identical on a new inode`, () => {
      const file = path.join(temp(), "events.jsonl");
      durableAppend(file, { n: 1 });
      const before = fs.readFileSync(file);
      const inode = fs.statSync(file).ino;
      expect(() => appendWith(io())(file, { n: 2 })).toThrow("failed");
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(fs.statSync(file).ino).not.toBe(inode);
      durableAppend(file, { n: 3 });
      expect(readDurableLines(file)).toEqual({
        records: [{ n: 1 }, { n: 3 }],
        truncated: false,
      });
      expect(fs.readdirSync(path.dirname(file))).toEqual(["events.jsonl"]);
    });
  }

  it("a failed first append leaves no file", () => {
    const file = path.join(temp(), "events.jsonl");
    expect(() => appendWith(tornWrite())(file, { n: 1 })).toThrow(
      "write failed",
    );
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a failed restore poisons the file for later appends", () => {
    const file = path.join(temp(), "events.jsonl");
    durableAppend(file, { n: 1 });
    // The append's fsync fails, and so does the restore's.
    expect(() => appendWith(failing("fsync", 2))(file, { n: 2 })).toThrow(
      /manual recovery required: journal .* unwritable after a failed rollback/,
    );
    expect(() => durableAppend(file, { n: 3 })).toThrow(
      /manual recovery required: journal .* unwritable after a failed rollback/,
    );
    // Other journals are unaffected.
    const other = path.join(path.dirname(file), "other.jsonl");
    durableAppend(other, { n: 1 });
    expect(readDurableLines(other).records).toEqual([{ n: 1 }]);
  });
});

describe("durableAppend repairs a torn tail", () => {
  it("keeps the tail in a .torn- copy and continues on a new inode", () => {
    const file = path.join(temp(), "events.jsonl");
    durableAppend(file, { n: 1 });
    fs.appendFileSync(file, '{"n":');
    const inode = fs.statSync(file).ino;
    expect(readDurableLines(file)).toEqual({
      records: [{ n: 1 }],
      truncated: true,
    });
    durableAppend(file, { n: 2 });
    expect(fs.readFileSync(file, "utf8")).toBe('{"n":1}\n{"n":2}\n');
    expect(fs.statSync(file).ino).not.toBe(inode);
    const copies = fs
      .readdirSync(path.dirname(file))
      .filter((name) => name.startsWith("events.jsonl.torn-"));
    expect(copies).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(path.dirname(file), copies[0]), "utf8"),
    ).toBe('{"n":1}\n{"n":');
  });

  it("cuts a file that holds nothing but a torn line", () => {
    const file = path.join(temp(), "events.jsonl");
    fs.writeFileSync(file, '{"n":');
    durableAppend(file, { n: 1 });
    expect(readDurableLines(file).records).toEqual([{ n: 1 }]);
  });

  it("leaves a clean file where it is", () => {
    const file = path.join(temp(), "events.jsonl");
    durableAppend(file, { n: 1 });
    const inode = fs.statSync(file).ino;
    durableAppend(file, { n: 2 });
    expect(fs.statSync(file).ino).toBe(inode);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["events.jsonl"]);
  });

  it("still refuses a poisoned path, torn or not", () => {
    const file = path.join(temp(), "events.jsonl");
    durableAppend(file, { n: 1 });
    expect(() => appendWith(failing("fsync", 2))(file, { n: 2 })).toThrow(
      /unwritable after a failed rollback/,
    );
    fs.appendFileSync(file, '{"n":');
    expect(() => durableAppend(file, { n: 3 })).toThrow(
      /unwritable after a failed rollback/,
    );
  });
});
