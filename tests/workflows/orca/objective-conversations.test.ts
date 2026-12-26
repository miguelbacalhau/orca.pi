import builtin, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRecordings } from "../../../src/core/subagents/api.ts";
import {
  conversationFile,
  conversationsOf,
  newConversation,
} from "../../../src/workflows/orca/objective-conversations.ts";
import { recordChild } from "../../core/subagents/fixtures/children.ts";
import { conversationAt } from "./objective-fixture.ts";

const KEY = "20261106-120000-two-files";
let logs: string;
beforeEach(() => {
  logs = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "orca-conversations-")),
    "logs",
  );
});
afterEach(() =>
  fs.rmSync(path.dirname(logs), { recursive: true, force: true }),
);
const names = () => fs.readdirSync(logs).sort();
/** How often `act` lists a directory. */
function listedBy(act: () => unknown): number {
  const list = vi.spyOn(builtin, "readdirSync");
  syncBuiltinESMExports();
  try {
    act();
    return list.mock.calls.length;
  } finally {
    list.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("the conversations of an objective", () => {
  it("are none without a log root, a directory or a file of its key", () => {
    expect(conversationFile(undefined, KEY)).toBeUndefined();
    expect(conversationFile(logs, KEY)).toBeUndefined();
    fs.mkdirSync(logs);
    expect(conversationFile(logs, KEY)).toBeUndefined();
    expect(conversationsOf(logs, KEY)).toEqual([]);
  });

  it("have the latest by the time in its name as the objective's", () => {
    const first = conversationAt(logs, KEY, "20261106-130000");
    expect(conversationFile(logs, KEY)).toBe(first);
    const last = conversationAt(logs, KEY, "20270101-000000");
    const between = conversationAt(logs, KEY, "20261231-235959");
    // Written last, and still not the latest.
    fs.appendFileSync(between, "{}\n");
    expect(conversationFile(logs, KEY)).toBe(last);
    expect(conversationsOf(logs, KEY)).toEqual([first, between, last]);
    fs.rmSync(last);
    expect(conversationFile(logs, KEY)).toBe(between);
    fs.rmSync(between);
    fs.rmSync(first);
    expect(conversationFile(logs, KEY)).toBeUndefined();
  });

  it("are told from those of a key that begins or ends as theirs", () => {
    const mine = conversationAt(logs, KEY, "20261106-130000");
    // Longer keys, of which this one is the start: a slug may end in a time.
    const longer = `${KEY}-more`;
    const timed = `${KEY}-20270101-000000`;
    const theirs = [
      conversationAt(logs, longer, "20270101-000000"),
      conversationAt(logs, timed, "20270202-000000"),
      conversationAt(logs, `x${KEY}`, "20270101-000000"),
    ];
    expect(conversationFile(logs, KEY)).toBe(mine);
    expect(conversationFile(logs, longer)).toBe(theirs[0]);
    expect(conversationFile(logs, timed)).toBe(theirs[1]);
    // Other names that have the key in them are none of it.
    for (const name of [
      `${KEY}-20270101-000000.jsonl.tmp`,
      `${KEY}-20270101-000000-2.jsonl`,
      `${KEY}-20270101-00000.jsonl`,
      `${KEY}.jsonl`,
    ])
      fs.writeFileSync(path.join(logs, name), '{"type":"session"}\n');
    expect(conversationsOf(logs, KEY)).toEqual([mine]);
  });

  it("are never a recording, nor a recording one of them", () => {
    const mine = conversationAt(logs, KEY, "20261106-130000");
    // An agent's recording, and one whose name reads as a later conversation.
    const recorded = recordChild(logs, { agent: "spec", cwd: "/w" });
    const named = path.join(logs, `${KEY}-20270101-000000.jsonl`);
    fs.copyFileSync(recorded.file, named);
    expect(conversationFile(logs, KEY)).toBe(mine);
    expect(conversationsOf(logs, KEY)).toEqual([mine]);
    // The copy has the id of its original: the listing reads what is in a file.
    expect(
      listRecordings(logs)
        .map(({ file }) => file)
        .sort(),
    ).toEqual([recorded.file, named].sort());
  });

  it("get a new one that is the latest, private, and Pi's to go on in", () => {
    const now = new Date("2026-11-06T13:00:00.000Z");
    const first = newConversation(logs, KEY, "/w", now);
    expect(path.basename(first)).toBe(`${KEY}-20261106-130000.jsonl`);
    expect(fs.statSync(first).mode & 0o777).toBe(0o600);
    expect(fs.statSync(logs).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(first, "utf8"))).toMatchObject({
      type: "session",
      cwd: "/w",
    });
    // In the same second, and with a clock that went back: each is later.
    const second = newConversation(logs, KEY, "/w", now);
    const third = newConversation(
      logs,
      KEY,
      "/w",
      new Date("2026-11-06T12:00:00.000Z"),
    );
    expect(names()).toEqual(
      ["130000", "130001", "130002"].map(
        (time) => `${KEY}-20261106-${time}.jsonl`,
      ),
    );
    expect(conversationsOf(logs, KEY)).toEqual([first, second, third]);
    expect(conversationFile(logs, KEY)).toBe(third);
    // Another objective's are its own, at the very time.
    const other = newConversation(logs, `${KEY}-more`, "/w", now);
    expect(path.basename(other)).toBe(`${KEY}-more-20261106-130000.jsonl`);
    expect(conversationFile(logs, KEY)).toBe(third);
  });

  it("list the log root only when it changed", () => {
    const first = conversationAt(logs, KEY, "20261106-130000");
    const long = new Date(Date.now() - 60_000);
    const settle = () => fs.utimesSync(logs, long, long);
    settle();
    expect(conversationFile(logs, KEY)).toBe(first);
    expect(listedBy(() => conversationFile(logs, KEY))).toBe(0);
    // A file that grows moves nothing of the directory.
    fs.appendFileSync(first, "{}\n");
    expect(listedBy(() => conversationFile(logs, `${KEY}-more`))).toBe(0);
    const next = conversationAt(logs, KEY, "20261106-130001");
    expect(listedBy(() => conversationFile(logs, KEY))).toBe(1);
    expect(conversationFile(logs, KEY)).toBe(next);
    // One that changed just before it was listed may change again unseen.
    expect(listedBy(() => conversationFile(logs, KEY))).toBe(1);
    settle();
    expect(conversationFile(logs, KEY)).toBe(next);
    expect(listedBy(() => conversationFile(logs, KEY))).toBe(0);
  });
});
