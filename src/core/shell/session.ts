import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type CallSession, EntryFeed } from "./feed.ts";
import { type CallGroup, type CallGroups, ReplyCalls } from "./groups.ts";

export type { CallSession };

/** Which calls one `SessionCalls` groups, and what it keeps of each. */
export interface CallKind {
  /** Whether a call of tool `name` with these arguments is one of them. */
  counts(name: string, args: unknown): boolean;
  /** What a result's `details` say of the call, for the row they share. */
  note?(details: unknown): string | undefined;
}

/**
 * The calls of one kind in Pi's own chat by reply, from the session's entries: the
 * record that `/resume`, `/reload`, `/tree` and a compaction bring back. It
 * is read when a row asks and the session's leaf has moved since, and then
 * only what is new, so a frame that nothing changed for costs one comparison.
 *
 * An event fills in only what no entry holds yet: a call whose message still
 * streams, which its row tells of, and whether the session runs.
 */
export class SessionCalls implements CallGroups {
  private readonly replies = new ReplyCalls();

  constructor(private readonly kind: CallKind) {}

  private readonly feed = new EntryFeed({
    restart: (entries) => this.restart(entries),
    next: (entry) => this.apply(entry, true),
  });
  private running = false;
  /** The calls a row told of that no entry has yet: those of the message that streams. */
  private readonly heard = new Set<string>();
  /** Saved calls that no row told of yet, with whether they failed or their reply was cut off. */
  private readonly unclaimed = new Map<string, boolean>();
  /** Calls a row told of that their message did not have in the end. */
  private readonly gone = new Set<string>();

  /**
   * A session began: it is read anew when a row next asks. Pi may have made
   * its rows before, so which are expanded stays known for those it shows.
   */
  attach(session: CallSession): void {
    this.feed.attach(session);
    this.running = false;
    this.heard.clear();
    this.unclaimed.clear();
    this.gone.clear();
  }

  /**
   * The chat was made anew from entries that may all be known, as `/tree`
   * does when it goes on to a later one: none of its rows streamed.
   */
  reread(): void {
    this.feed.reread();
    this.heard.clear();
    this.unclaimed.clear();
    this.gone.clear();
  }

  dropped(callId: string): boolean {
    return this.gone.has(callId);
  }

  /** The model works on a reply, or no longer. */
  setRunning(running: boolean): void {
    this.running = running;
  }

  of(callId: string): CallGroup | undefined {
    this.sync();
    return this.replies.of(callId, this.running);
  }

  /** A result's note as its row gets it, before the entry that holds it is read. */
  noted(callId: string, details: unknown): void {
    this.replies.note(callId, this.noteOf(details));
  }

  /** What a result that came says of its call: at least that it came, where notes are kept. */
  private noteOf(details: unknown): string | undefined {
    const { note } = this.kind;
    return note ? (note(details) ?? "") : undefined;
  }

  drawn(callId: string, row: { expanded: boolean; waiting: boolean }): void {
    this.replies.expand(callId, row.expanded);
    // Every row waits for its result as Pi makes it, one of a chat it
    // rebuilds too: only while a reply runs can it be a call that streams,
    // and then the entries are read first, which have all the others.
    this.sync();
    // A saved call whose shell row Pi makes only now, as it runs or as the
    // chat is made anew: it is the reply's for good.
    const cut = this.unclaimed.get(callId);
    if (cut !== undefined) {
      this.unclaimed.delete(callId);
      this.replies.call(callId);
      if (cut) this.replies.fail(callId);
      return;
    }
    // One that was dropped stays so, however often its row is drawn again.
    if (!this.running || !row.waiting || this.gone.has(callId)) return;
    if (this.replies.has(callId)) return;
    this.heard.add(callId);
    this.replies.call(callId);
  }

  /**
   * The call began to run: it was made, whatever the message saved after
   * it holds. A result alone does not say so, since Pi gives one to every
   * row that waits when a reply is cut off.
   */
  ran(callId: string): void {
    // First what its message came to hold: a call that turned out to be of
    // another kind, as a read that loads a skill, is let go of there.
    this.sync();
    this.heard.delete(callId);
  }

  private sync(): void {
    this.feed.sync();
  }

  /** The chat as it is shown, read whole: nothing of it streamed. */
  private restart(entries: readonly SessionEntry[]): void {
    this.unclaimed.clear();
    const shown = new Set<string>();
    for (const entry of entries)
      for (const callId of this.callsOf(entry)) shown.add(callId);
    this.replies.clear((callId) => shown.has(callId) || this.heard.has(callId));
    for (const entry of entries) this.apply(entry, false);
    // What streams comes after all that is saved.
    for (const callId of this.heard) this.replies.call(callId);
  }

  /** `live`: the entry was saved since the last read, so its rows were made as it streamed. */
  private apply(entry: SessionEntry, live: boolean): void {
    if (parts(entry)) this.replies.part();
    if (entry.type !== "message") return;
    const { message } = entry;
    if (message.role === "assistant") {
      const saved = this.callsOf(entry);
      // Pi draws the calls of a reply that was cut off as failed.
      const cut =
        message.stopReason === "aborted" || message.stopReason === "error";
      for (const callId of saved) {
        // A call no shell row told of as it streamed has another row, made
        // before its tool's name came: it cannot carry the reply's.
        // Unless Pi makes that row only now, when the call runs.
        if (live && !this.replies.has(callId)) {
          this.unclaimed.set(callId, cut);
          continue;
        }
        this.replies.call(callId);
        if (cut) this.replies.fail(callId);
      }
      // The message that streamed is this one: what it no longer has was
      // dropped on the way, as a retry drops what came before it.
      const made = allCalls(entry);
      for (const callId of this.heard)
        if (!saved.includes(callId)) {
          this.replies.remove(callId);
          // Dropped on the way, or of another kind after all: that one is drawn.
          if (!made.has(callId)) this.gone.add(callId);
        }
      this.heard.clear();
    } else if (message.role === "toolResult") {
      const callId = message.toolCallId;
      // Of a call that is none of these, all of this does nothing.
      if (message.isError) {
        if (this.unclaimed.has(callId)) this.unclaimed.set(callId, true);
        this.replies.fail(callId);
      } else this.replies.note(callId, this.noteOf(message.details));
    }
  }

  /** The calls of this kind a saved reply makes; an old one may have no content. */
  private callsOf(entry: SessionEntry): string[] {
    if (entry.type !== "message" || entry.message.role !== "assistant")
      return [];
    const content: unknown = entry.message.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) =>
      block?.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string" &&
      this.kind.counts(block.name, block.arguments)
        ? [block.id]
        : [],
    );
  }
}

/** Whether an entry is a message put to the model, which a reply follows. */
const parts = (entry: SessionEntry): boolean =>
  entry.type === "custom_message" ||
  entry.type === "compaction" ||
  entry.type === "branch_summary" ||
  (entry.type === "message" && entry.message.role === "user");

/** Every call a saved reply makes, of whatever tool. */
function allCalls(entry: SessionEntry): Set<string> {
  const content: unknown =
    entry.type === "message" && entry.message.role === "assistant"
      ? entry.message.content
      : undefined;
  return new Set(
    Array.isArray(content)
      ? content.flatMap((block) =>
          block?.type === "toolCall" && typeof block.id === "string"
            ? [block.id]
            : [],
        )
      : [],
  );
}
