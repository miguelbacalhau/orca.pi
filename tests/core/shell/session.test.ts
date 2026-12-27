import {
  buildContextEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  type CallSession,
  SessionCalls,
} from "../../../src/core/shell/session.ts";

/** A session as Pi keeps one: a tree of entries and the leaf it is at. */
class Session implements CallSession {
  entries: SessionEntry[] = [];
  leaf: string | null = null;
  /** How often everything was read, and how many entries were looked up. */
  whole = 0;
  looked = 0;
  /** Who hears of a result, for the rows that a chat has. */
  chats: ((callId: string) => void)[] = [];
  private n = 0;

  getLeafId() {
    return this.leaf;
  }
  getEntry(id: string) {
    this.looked++;
    return this.entries.find((entry) => entry.id === id);
  }
  buildContextEntries() {
    this.whole++;
    return buildContextEntries(this.entries, this.leaf);
  }

  private save(entry: object): string {
    const id = `e${++this.n}`;
    this.entries.push({
      id,
      parentId: this.leaf,
      timestamp: "2026-01-01T00:00:00.000Z",
      ...entry,
    } as SessionEntry);
    this.leaf = id;
    return id;
  }
  message(message: object): string {
    return this.save({ type: "message", message });
  }
  user(text = "Go"): string {
    return this.message({ role: "user", content: [{ type: "text", text }] });
  }
  /** A reply that calls these tools: `id` or `[id, name]`. */
  reply(calls: (string | [string, string])[], stopReason = "toolUse"): string {
    // Pi has the calls of one that was cut off fail, each in its row.
    if (stopReason === "aborted")
      for (const call of calls)
        for (const told of this.chats)
          told(typeof call === "string" ? call : call[0]);
    return this.message({
      role: "assistant",
      stopReason,
      content: [
        { type: "thinking", thinking: "Hm" },
        ...calls.map((call) => {
          const [id, name] = typeof call === "string" ? [call, "bash"] : call;
          return { type: "toolCall", id, name, arguments: {} };
        }),
      ],
    });
  }
  result(toolCallId: string, isError = false, toolName = "bash"): string {
    // Pi hands it to the call's row first.
    for (const told of this.chats) told(toolCallId);
    return this.message({
      role: "toolResult",
      toolCallId,
      toolName,
      content: [],
      isError,
    });
  }
  custom(type: "custom" | "custom_message"): string {
    return this.save(
      type === "custom"
        ? { type, customType: "orca:notice", data: {} }
        : { type, customType: "orca:hub", content: "Hi", display: true },
    );
  }
  compact(firstKeptEntryId: string): string {
    return this.save({
      type: "compaction",
      summary: "Before",
      firstKeptEntryId,
      tokensBefore: 1,
    });
  }
}

/** The rows Pi makes for the calls of a message that streams. */
const streamed = (groups: SessionCalls, ...ids: string[]) => {
  for (const id of ids) groups.drawn(id, { expanded: false, waiting: true });
};
/** The rows Pi makes of saved calls as it makes a chat anew: each waits until it is told its result. */
const remade = (groups: SessionCalls, ids: string[], expanded = false) => {
  for (const id of ids)
    for (const waiting of [true, false])
      groups.drawn(id, { expanded, waiting });
};
/** The chat of a session, with a row for each call that is saved, as Pi makes them. */
const attached = (session: Session) => {
  const groups = new SessionCalls({ counts: (name) => name === "bash" });
  groups.attach(session);
  const drawn = groups.drawn.bind(groups);
  const rows = new Map<string, boolean>();
  groups.drawn = (id, row) => {
    rows.set(id, row.expanded);
    drawn(id, row);
  };
  session.chats.push((id) => {
    const expanded = rows.get(id);
    if (expanded !== undefined) groups.drawn(id, { expanded, waiting: false });
  });
  const messages = session.entries.flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
  const ended = new Set(
    messages.flatMap((message) =>
      message.role === "toolResult" ? [message.toolCallId] : [],
    ),
  );
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (const block of message.content)
      if (block?.type === "toolCall" && block.id)
        groups.drawn(block.id, {
          expanded: false,
          waiting: !ended.has(block.id) && message.stopReason !== "aborted",
        });
  }
  return groups;
};
/** Every call's standing, as `count/failed` with `*` on the one that carries the row. */
const standing = (groups: SessionCalls, ids: string[]) =>
  ids.map((id) => {
    const group = groups.of(id);
    return group
      ? `${group.count}/${group.failed}${group.last ? "*" : ""}${group.working ? "w" : ""}`
      : "-";
  });

describe("the shell calls of Pi's chat, by reply", () => {
  it("groups what a reply ran, over thinking, other tools, notices and several messages of the model", () => {
    const session = new Session();
    session.user();
    session.reply(["a", ["r", "read"]]);
    session.result("a");
    session.result("r", true, "read");
    session.custom("custom");
    session.reply(["b", "c"]);
    session.result("b", true);
    session.result("c");
    session.user("And");
    session.reply(["d"]);
    const groups = attached(session);
    expect(standing(groups, ["a", "b", "c", "d", "r"])).toEqual([
      "3/1",
      "3/1",
      "3/1*",
      "1/0*",
      "-",
    ]);
  });

  it("parts a reply at a message put to the model, the user's in the middle of it too", () => {
    for (const part of [
      (s: Session) => s.user("Wait"),
      (s: Session) => s.custom("custom_message"),
    ]) {
      const session = new Session();
      session.user();
      session.reply(["a"]);
      session.result("a");
      part(session);
      session.reply(["b"]);
      expect(standing(attached(session), ["a", "b"])).toEqual(["1/0*", "1/0*"]);
    }
  });

  it("is the same read as it grows and read later, and reads only what is new", () => {
    const session = new Session();
    const followed = attached(session);
    followed.setRunning(true);
    const ids = ["a", "b", "c", "d"];
    const steps = [
      () => session.user(),
      () => session.reply(["a", "b"]),
      () => session.result("a", true),
      () => session.result("b"),
      () => session.reply(["c"]),
      () => session.result("c"),
      () => session.user("More"),
      () => session.reply(["d"], "aborted"),
    ];
    const streams = [[], ["a", "b"], [], [], ["c"], [], [], ["d"]];
    for (const [index, step] of steps.entries()) {
      streamed(followed, ...(streams[index] ?? []));
      step();
      // But for which works: nobody reads a chat anew while one does.
      expect(standing(followed, ids).map((of) => of.replace("w", ""))).toEqual(
        standing(attached(session), ids),
      );
    }
    expect(standing(followed, ids)).toEqual(["3/1", "3/1", "3/1*", "1/1*w"]);
    // Once whole, then entry by entry; a frame that nothing changed for reads nothing.
    expect(session.whole).toBe(steps.length + 1);
    const { looked } = session;
    session.whole = 0;
    for (let frame = 0; frame < 100; frame++) standing(followed, ids);
    expect([session.whole, session.looked]).toEqual([0, looked]);
    session.result("d");
    standing(followed, ids);
    expect([session.whole, session.looked]).toEqual([0, looked + 1]);
  });

  it("says that the last reply works only while the session runs", () => {
    const session = new Session();
    session.user();
    session.reply(["a"]);
    const groups = attached(session);
    expect(standing(groups, ["a"])).toEqual(["1/0*"]);
    // Before the message that this run is for is saved, and as it is tried
    // again, what was done is not going on: it is once there is more of it.
    groups.setRunning(true);
    expect(standing(groups, ["a"])).toEqual(["1/0*"]);
    streamed(groups, "b");
    expect(standing(groups, ["a", "b"])).toEqual(["2/0w", "2/0*w"]);
    session.reply(["b"]);
    session.user("Stop");
    expect(standing(groups, ["a", "b"])).toEqual(["2/0", "2/0*"]);
    groups.setRunning(false);
    groups.attach(session);
    expect(standing(groups, ["a", "b"])).toEqual(["2/0", "2/0*"]);
  });

  it("takes a call that still streams into the running reply, and keeps it there once saved", () => {
    const session = new Session();
    session.user();
    session.reply(["a"]);
    session.result("a");
    const groups = attached(session);
    const waiting = { expanded: false, waiting: true };
    // Not while nothing runs: a row of a chat that Pi is about to replace.
    groups.drawn("x", waiting);
    expect(standing(groups, ["x"])).toEqual(["-"]);
    groups.setRunning(true);
    groups.drawn("b", { expanded: false, waiting: false });
    expect(standing(groups, ["b"])).toEqual(["-"]);
    // Two calls of one message, in the order Pi makes their rows.
    groups.drawn("b", waiting);
    groups.drawn("c", waiting);
    groups.drawn("b", waiting);
    expect(standing(groups, ["a", "b", "c"])).toEqual([
      "3/0w",
      "3/0w",
      "3/0*w",
    ]);
    session.reply(["b", "c"]);
    session.result("b", true);
    expect(standing(groups, ["a", "b", "c"])).toEqual([
      "3/1w",
      "3/1w",
      "3/1*w",
    ]);
    // After the user's message, a call that streams begins the next row.
    session.user("Also");
    groups.drawn("d", waiting);
    expect(standing(groups, ["c", "d"])).toEqual(["3/1*", "1/0*w"]);
  });

  it("follows the chat to another branch and through a compaction", () => {
    const session = new Session();
    session.user();
    const first = session.reply(["a"]);
    session.result("a");
    const kept = session.reply(["b"]);
    session.result("b");
    const groups = attached(session);
    expect(standing(groups, ["a", "b"])).toEqual(["2/0", "2/0*"]);
    // `/tree` back to the first reply, and on from there.
    session.leaf = first;
    expect(standing(groups, ["a", "b"])).toEqual(["1/0*", "-"]);
    remade(groups, ["a"]);
    session.result("a", true);
    groups.setRunning(true);
    streamed(groups, "c");
    session.reply(["c"]);
    groups.setRunning(false);
    expect(standing(groups, ["a", "b", "c"])).toEqual(["2/1", "-", "2/1*"]);
    // And to the other branch again, where a compaction then cuts the first call off.
    session.leaf = kept;
    session.result("b");
    remade(groups, ["a", "b"]);
    expect(standing(groups, ["a", "b", "c"])).toEqual(["2/0", "2/0*", "-"]);
    groups.drawn("a", { expanded: true, waiting: false });
    groups.drawn("b", { expanded: true, waiting: false });
    session.compact(kept);
    remade(groups, ["b"], true);
    groups.setRunning(true);
    streamed(groups, "d");
    session.reply(["d"]);
    groups.setRunning(false);
    // The summary is where the compaction was: between what was kept and what followed.
    expect(standing(groups, ["a", "b", "d"])).toEqual(["-", "1/0*", "1/0*"]);
    // What stayed in the chat is still open, what left is forgotten.
    expect(groups.of("b")?.open).toBe(true);
    expect(standing(attached(session), ["a", "b", "d"])).toEqual(
      standing(groups, ["a", "b", "d"]),
    );
  });

  it("knows nothing before a session began, and nothing of the one before", () => {
    const groups = new SessionCalls({ counts: (name) => name === "bash" });
    expect(groups.of("a")).toBeUndefined();
    groups.setRunning(true);
    groups.drawn("a", { expanded: false, waiting: true });
    expect(standing(groups, ["a"])).toEqual(["1/0*w"]);
    groups.drawn("a", { expanded: true, waiting: true });
    // Pi makes a resumed chat's rows before the session is said to begin.
    const session = new Session();
    session.user();
    session.reply(["a", "b"]);
    groups.drawn("b", { expanded: true, waiting: false });
    groups.attach(session);
    expect(standing(groups, ["a", "b"])).toEqual(["2/0", "2/0*"]);
    expect(groups.of("a")?.open).toBe(true);
    groups.attach(new Session());
    expect(standing(groups, ["a"])).toEqual(["-"]);
  });

  it("lets go of a streamed call that the saved message no longer has", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a");
    session.reply(["a"]);
    session.result("a", true);
    // A retry drops what had streamed: the message is saved without it.
    streamed(groups, "gone", "b");
    groups.drawn("gone", { expanded: true, waiting: true });
    expect(standing(groups, ["a", "gone", "b"])).toEqual([
      "3/1w",
      "3/1w",
      "3/1*w",
    ]);
    session.reply(["b"]);
    expect(standing(groups, ["a", "gone", "b"])).toEqual([
      "2/1w",
      "-",
      "2/1*w",
    ]);
    expect(groups.of("a")?.open).toBe(false);
    // The row the chat still holds for it draws nothing: it is no command alone.
    expect(groups.dropped("gone")).toBe(true);
    expect(groups.dropped("b")).toBe(false);
    // One that ended with nothing at all drops them too.
    streamed(groups, "c");
    session.reply([], "error");
    expect(standing(groups, ["b", "c"])).toEqual(["2/1*w", "-"]);
    expect(standing(attached(session), ["a", "b"])).toEqual(["2/1", "2/1*"]);
  });

  it("lets a call go that was saved as one of another kind, and draws it", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    // As it streamed in it looked like one of these.
    streamed(groups, "a", "other");
    expect(standing(groups, ["a", "other"])).toEqual(["2/0w", "2/0*w"]);
    session.reply(["a", ["other", "read"]]);
    groups.ran("other");
    expect(standing(groups, ["a", "other"])).toEqual(["1/0*w", "-"]);
    // It was made, so its row is no leftover.
    expect(groups.dropped("other")).toBe(false);
  });

  it("keeps a call that ran, whatever the message saved after it holds", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    // A call some tool made by itself: no message of the model has it.
    streamed(groups, "nested");
    groups.ran("nested");
    session.reply(["b"]);
    expect(groups.dropped("nested")).toBe(false);
    expect(standing(groups, ["nested"])).toEqual(["1/0*w"]);
  });

  it("lets go of a streamed call when the reply is cut off, though Pi gives its row a result", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a");
    session.reply(["a"]);
    groups.ran("a");
    session.result("a");
    streamed(groups, "gone", "b");
    // Aborted: every row that waits gets an error, then the message is saved.
    groups.drawn("gone", { expanded: false, waiting: false });
    groups.drawn("b", { expanded: false, waiting: false });
    session.reply(["b"], "aborted");
    groups.setRunning(false);
    expect(standing(groups, ["a", "gone", "b"])).toEqual(["2/1", "-", "2/1*"]);
    expect(groups.dropped("gone")).toBe(true);
    // Opening the rows draws it again, and it stays dropped.
    groups.setRunning(true);
    groups.drawn("gone", { expanded: true, waiting: true });
    groups.drawn("gone", { expanded: false, waiting: true });
    expect(groups.dropped("gone")).toBe(true);
    expect(standing(groups, ["a", "gone", "b"])).toEqual(["2/1", "-", "2/1*"]);
  });

  it("takes in a saved call whose row is made while nothing runs, as when the chat is made anew", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a");
    session.reply(["a"]);
    session.result("a");
    // Its tool's name came late: the row Pi made then is not the shell's.
    session.reply(["late"]);
    session.result("late", true);
    groups.setRunning(false);
    expect(standing(groups, ["a", "late"])).toEqual(["1/0*", "-"]);
    // Pi makes the chat anew at the same entry, with a shell row for it.
    groups.drawn("late", { expanded: false, waiting: false });
    // With what its saved result says of it.
    expect(standing(groups, ["a", "late"])).toEqual(["2/1", "2/1*"]);
  });

  it("takes in a call whose row Pi makes only once its message is saved", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a");
    session.reply(["a", "b", "c"], "toolUse");
    expect(standing(groups, ["a", "b", "c"])).toEqual(["1/0*w", "-", "-"]);
    // The rows come as each call starts to run.
    streamed(groups, "b");
    session.result("a");
    session.result("b", true);
    streamed(groups, "c");
    session.result("c");
    session.reply(["d"]);
    streamed(groups, "d");
    expect(standing(groups, ["a", "b", "c", "d"])).toEqual([
      "4/1w",
      "4/1w",
      "4/1w",
      "4/1*w",
    ]);
    expect(groups.dropped("b")).toBe(false);
  });

  it("lets go of a call that another extension came to draw, whose row says no more", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a", "theirs");
    session.reply(["a", "theirs"]);
    session.result("a", true);
    // It drew the call as its arguments came: Orca's row hears of no result.
    session.chats = [];
    session.result("theirs");
    expect(standing(groups, ["a", "theirs"])).toEqual(["1/1*w", "-"]);
  });

  it("has each reply's rows to itself once the chat is made anew", () => {
    const session = new Session();
    session.user();
    session.reply(["a", "theirs"]);
    session.result("a", true);
    const tip = session.result("theirs");
    const groups = attached(session);
    expect(standing(groups, ["a", "theirs"])).toEqual(["2/1", "2/1*"]);
    // `/tree`: from now on another extension draws the second.
    session.leaf = tip;
    groups.reread();
    expect(standing(groups, ["a", "theirs"])).toEqual(["2/1", "2/1*"]);
    remade(groups, ["a"]);
    expect(standing(groups, ["a", "theirs"])).toEqual(["1/1*", "-"]);
    // Asked for as it is made or exported alone, it is still the other's.
    groups.drawn("theirs", { expanded: false, waiting: true });
    expect(standing(groups, ["a", "theirs"])).toEqual(["1/1*", "-"]);
  });

  it("takes no row for gone that is asked for again, as an export does", () => {
    const session = new Session();
    session.user();
    session.reply(["a", "b"]);
    session.result("a");
    session.result("b");
    const groups = attached(session);
    for (const id of ["a", "b"])
      groups.drawn(id, { expanded: false, waiting: true });
    expect(standing(groups, ["a", "b"])).toEqual(["2/0", "2/0*"]);
  });

  it("keeps a reply open that a click opened, through a compaction", () => {
    const session = new Session();
    session.user();
    const kept = session.reply(["a", "b"]);
    session.result("a");
    session.result("b");
    const groups = attached(session);
    groups.toggle("a");
    expect(groups.of("b")?.open).toBe(true);
    session.compact(kept);
    remade(groups, ["a", "b"]);
    expect(groups.of("a")?.open).toBe(true);
    expect(groups.of("b")).toMatchObject({ open: true, last: true, count: 2 });
  });

  it("knows what the session ended before, whatever runs since", () => {
    const session = new Session();
    session.user();
    session.reply(["a", "b"]);
    session.result("a");
    const groups = attached(session);
    const lost = () => ["a", "b", "c"].map((id) => groups.lost(id));
    expect(lost()).toEqual([false, true, false]);
    // Before the message is saved that the new run is for, and after.
    groups.setRunning(true);
    expect(lost()).toEqual([false, true, false]);
    session.user("Go on");
    session.reply(["c"]);
    expect(lost()).toEqual([false, true, false]);
    groups.setRunning(false);
    expect(lost()).toEqual([false, true, true]);
  });

  it("reads the chat anew when /tree goes on to entries it had not shown", () => {
    const session = new Session();
    session.user();
    const back = session.reply(["a"]);
    session.result("a");
    session.reply(["b", "c"]);
    session.result("b");
    const tip = session.result("c");
    const groups = attached(session);
    expect(standing(groups, ["a", "b", "c"])).toEqual(["3/0", "3/0", "3/0*"]);
    session.leaf = back;
    groups.reread();
    expect(standing(groups, ["a", "b", "c"])).toEqual(["1/0*", "-", "-"]);
    // Forward again: entries below the one read, and none of them streamed.
    session.leaf = tip;
    groups.reread();
    remade(groups, ["a", "b", "c"]);
    expect(standing(groups, ["a", "b", "c"])).toEqual(["3/0", "3/0", "3/0*"]);
  });

  it("leaves out a saved call no shell row was made for as it streamed", () => {
    const session = new Session();
    session.user();
    const groups = attached(session);
    groups.setRunning(true);
    streamed(groups, "a");
    session.reply(["a"]);
    session.result("a");
    // Its tool's name came after Pi had made its row, which is not the shell's.
    session.reply(["late"]);
    session.result("late", true);
    expect(standing(groups, ["a", "late"])).toEqual(["1/0*w", "-"]);
    // In a chat Pi makes anew, it has a shell row like the others.
    expect(standing(attached(session), ["a", "late"])).toEqual(["2/1", "2/1*"]);
  });

  it("reads a message without content, and a chat that was read while a call streams", () => {
    const session = new Session();
    session.user();
    session.message({ role: "assistant", stopReason: "stop", content: null });
    session.message({ role: "assistant", stopReason: "stop" });
    session.message({
      role: "assistant",
      stopReason: "toolUse",
      content: [
        null,
        { type: "toolCall", name: "bash" },
        { type: "toolCall", id: "a", name: "bash" },
      ],
    });
    const groups = attached(session);
    expect(standing(groups, ["a"])).toEqual(["1/0*"]);
    // Heard before the session was first read: it comes after all that is saved.
    const late = new SessionCalls({ counts: (name) => name === "bash" });
    late.setRunning(true);
    late.attach(session);
    late.setRunning(true);
    streamed(late, "a", "b");
    expect(standing(late, ["a", "b"])).toEqual(["2/0w", "2/0*w"]);
  });
});
