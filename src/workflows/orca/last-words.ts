import * as fs from "node:fs";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { logRoot } from "../../session/agents/api.ts";
import { HUB_MESSAGE } from "./objective-child.ts";
import { conversationFile } from "./objective-conversations.ts";

/** The most of a session's last answer that is kept: its end, where it asks. */
const ANSWER = 3000;

/** `text` without the string it was cut from, which it would keep in memory. */
const copied = (text: string): string =>
  Buffer.from(text, "utf16le").toString("utf16le");

/** What the session of an objective said last, by its conversation as it is saved. */
export interface LastWords {
  lastAnswer?: { at: string; text: string };
  /** The summary of the hub's last message, when that came after. */
  unanswered?: string;
}

/** How `words` go on with `text`, whole lines of the conversation. */
function goOn(words: LastWords, text: string): LastWords {
  let unanswered: string | undefined;
  // From the end, where the answer is: most lines need not be parsed.
  for (const line of text.split("\n").reverse()) {
    const [entry] = parseSessionEntries(line);
    if (
      entry?.type === "custom_message" &&
      entry.customType === HUB_MESSAGE &&
      unanswered === undefined
    )
      unanswered =
        (entry.details as { summary?: string } | undefined)?.summary ?? "";
    if (entry?.type !== "message" || entry.message.role !== "assistant")
      continue;
    const { content, errorMessage: failed } = entry.message;
    const said =
      content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim() || (failed ? `It failed: ${failed}` : "");
    if (said === "") continue;
    return {
      lastAnswer: {
        at: entry.timestamp,
        text: copied(said.length > ANSWER ? `…${said.slice(-ANSWER)}` : said),
      },
      ...(unanswered === undefined ? {} : { unanswered }),
    };
  }
  return unanswered === undefined ? words : { ...words, unanswered };
}

/** The most of what was read that is compared, to know a file that grew from one written anew. */
const MARK = 1024;

interface Read {
  /** Which file it was, and how it stood. */
  file: string;
  size: number;
  stamp: string;
  /** Where its whole lines ended, the last bytes before that, and what they came to. */
  end: number;
  mark: Buffer;
  whole: LastWords;
  /** The same with a last line that has no end yet. */
  words: LastWords;
}
/** The most conversations that are kept. */
const KEPT = 32;
/** What was read of each conversation, by its path, the last one read last. */
const reads = new Map<string, Read>();

const fileOf = ({ dev, ino }: fs.Stats) => `${dev}:${ino}`;
const stampOf = (stat: fs.Stats) =>
  `${fileOf(stat)}:${stat.size}:${stat.mtimeMs}`;

/**
 * Another once `lastWords` may say something else; null without a
 * conversation. Which file it is costs a stat of the log root `logs`, which
 * is listed only when it changed.
 */
export function conversationStamp(
  key: string,
  logs: string | undefined = logRoot(),
): string | null {
  const file = conversationFile(logs, key);
  if (file === undefined) return null;
  try {
    return stampOf(fs.statSync(file));
  } catch {
    return null;
  }
}

function readAt(fd: number, from: number, to: number): Buffer {
  const bytes = Buffer.alloc(to - from);
  return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, from));
}

/**
 * What the session of objective `key` said last, from its conversation under
 * the log root `logs`, the latest of its sessions, whether or not it runs,
 * and the hub's last message when that came after. One that has not moved
 * since the last look is not opened, and of one that grew only what is new
 * is read.
 */
export function lastWords(
  key: string,
  logs: string | undefined = logRoot(),
): LastWords {
  const at = conversationFile(logs, key);
  // It has said nothing yet.
  if (at === undefined) return {};
  let fd: number | undefined;
  try {
    const last = reads.get(at);
    if (last && last.stamp === stampOf(fs.statSync(at))) return last.words;
    fd = fs.openSync(at, "r");
    const stat = fs.fstatSync(fd);
    const { size } = stat;
    const file = fileOf(stat);
    // Pi writes a conversation anew in the same file.
    const grew =
      last?.file === file &&
      last.size < size &&
      readAt(fd, last.end - last.mark.length, last.end).equals(last.mark);
    const from = grew ? last.end : 0;
    const bytes = readAt(fd, from, size);
    const lines = bytes.lastIndexOf("\n") + 1;
    const whole = goOn(
      grew ? last.whole : {},
      bytes.toString("utf8", 0, lines),
    );
    const end = from + lines;
    const words = goOn(whole, bytes.toString("utf8", lines));
    const mark = readAt(fd, Math.max(0, end - MARK), end);
    reads.delete(at);
    const stamp = stampOf(stat);
    reads.set(at, { file, size, stamp, end, mark, whole, words });
    for (const old of [...reads.keys()].slice(0, -KEPT)) reads.delete(old);
    return words;
  } catch {
    // It has said nothing yet.
    reads.delete(at);
    return {};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
