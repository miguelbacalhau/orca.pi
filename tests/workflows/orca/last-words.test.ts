import builtin, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastWords } from "../../../src/workflows/orca/last-words.ts";
import { HUB_MESSAGE } from "../../../src/workflows/orca/objective-child.ts";
import { conversationAt, SESSION_HEAD } from "./objective-fixture.ts";

const KEY = "20261106-120000-two-files";
const at = "2026-11-06T12:00:00.000Z";
const entry = (value: object) =>
  `${JSON.stringify({ timestamp: at, ...value })}\n`;
const says = (text: string, over: object = {}) =>
  entry({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text }], ...over },
  });
const user = (text: string) =>
  entry({ type: "message", message: { role: "user", content: text } });
const hub = (summary?: string) =>
  entry({
    type: "custom_message",
    customType: HUB_MESSAGE,
    details: { summary },
  });

/** The log root, and the objective's conversation in it. */
let logs: string;
let file: string;
beforeEach(() => {
  logs = fs.mkdtempSync(path.join(os.tmpdir(), "orca-words-"));
  file = conversationAt(logs, KEY);
});
afterEach(() => fs.rmSync(logs, { recursive: true, force: true }));
const words = () => lastWords(KEY, logs);
/** Writes the conversation anew: Pi's header, and then `lines`. */
const write = (lines: string, at = file) =>
  fs.writeFileSync(at, SESSION_HEAD + lines);
const answer = (text: string) => ({ lastAnswer: { at, text } });

/** How many bytes `act` has read into buffers. */
function readBy(act: () => unknown): number {
  const read = vi.spyOn(builtin, "readSync");
  syncBuiltinESMExports();
  try {
    act();
    return read.mock.results.reduce((sum, { value }) => sum + value, 0);
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("the last words of a conversation", () => {
  it("are the last answer with words in it, and what the hub said since", () => {
    expect(words()).toEqual({});
    const steps: [string, object][] = [
      [hub("first"), { unanswered: "first" }],
      [says("One"), answer("One")],
      [user("Go on"), answer("One")],
      [says("", { content: [{ type: "toolCall" }] }), answer("One")],
      ["not json\n", answer("One")],
      [hub("a"), { ...answer("One"), unanswered: "a" }],
      [hub("b") + says(" "), { ...answer("One"), unanswered: "b" }],
      [hub(), { ...answer("One"), unanswered: "" }],
      [
        says("", { content: [], errorMessage: "no login" }),
        answer("It failed: no login"),
      ],
      [says(`${"x".repeat(3000)}?`), answer(`…${"x".repeat(2999)}?`)],
    ];
    for (const [line, expected] of steps) {
      fs.appendFileSync(file, line);
      expect(words()).toEqual(expected);
      // Read whole, by another name, it comes to the same.
      const other = `${KEY}-whole`;
      const copy = conversationAt(logs, other);
      fs.rmSync(copy);
      fs.copyFileSync(file, copy);
      expect(lastWords(other, logs)).toEqual(expected);
    }
  });

  it("are read on from where the file ended, a line in the middle of its writing too", () => {
    write(says("One") + user("x".repeat(100_000)));
    expect(readBy(words)).toBeGreaterThan(100_000);
    expect(readBy(words)).toBe(0);
    fs.appendFileSync(file, user("More"));
    expect(readBy(words)).toBeLessThan(5000);
    expect(words()).toEqual(answer("One"));

    const line = says("Drei Äpfel");
    const bytes = Buffer.from(line);
    const middle = bytes.indexOf("Ä") + 1;
    fs.appendFileSync(file, bytes.subarray(0, middle));
    expect(words()).toEqual(answer("One"));
    fs.appendFileSync(file, bytes.subarray(middle, -1));
    expect(words()).toEqual(answer("Drei Äpfel"));
    fs.appendFileSync(file, `\n${hub("Next")}`);
    expect(words()).toEqual({ ...answer("Drei Äpfel"), unanswered: "Next" });
  });

  it("are read anew from a file that was cut, written over or replaced", () => {
    write(says("One") + says("Two"));
    expect(words()).toEqual(answer("Two"));
    fs.truncateSync(file, Buffer.byteLength(SESSION_HEAD + says("One")));
    expect(words()).toEqual(answer("One"));
    // In the same file, and longer than it was.
    write(user("Another conversation, with no answer yet"));
    expect(words()).toEqual({});
    write(says("Three"));
    expect(words()).toEqual(answer("Three"));
    // Another file, which begins as the last did.
    write(says("Three") + says("Four"), `${file}.new`);
    fs.renameSync(`${file}.new`, file);
    expect(words()).toEqual(answer("Four"));
    fs.rmSync(file);
    expect(words()).toEqual({});
  });

  it("are those of the latest session, once the objective has another", () => {
    write(says("Old"));
    expect(words()).toEqual(answer("Old"));
    const next = conversationAt(logs, KEY, "20261106-120001");
    expect(words()).toEqual({});
    write(says("New"), next);
    expect(words()).toEqual(answer("New"));
    // Whoever deletes it is back in the one before.
    fs.rmSync(next);
    expect(words()).toEqual(answer("Old"));
  });

  it("keep no more in memory than they are, of so many conversations", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const used = () => {
      gc();
      return process.memoryUsage().heapUsed;
    };
    const keys = Array.from({ length: 33 }, (_, n) => `${KEY}-${n}`);
    const [first, second] = keys as [string, string];
    const before = used();
    for (const key of keys) {
      write(says(`${key} ${"x".repeat(1_000_000)}`), conversationAt(logs, key));
      expect(lastWords(key, logs).lastAnswer?.text).toHaveLength(3001);
    }
    expect(used() - before).toBeLessThan(10_000_000);
    expect(readBy(() => lastWords(second, logs))).toBe(0);
    expect(readBy(() => lastWords(first, logs))).toBeGreaterThan(1_000_000);
  });
});
