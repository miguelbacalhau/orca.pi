import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type CallSession, EntryFeed } from "./feed.ts";
import { type CallGroup, type CallGroups, ReplyCalls } from "./groups.ts";

export type { CallSession };

/** Which calls one `SessionCalls` groups, and what it keeps of each. */
export interface CallKind {
  /** Whether a call of tool `name` with these arguments is one of them. */
  counts(name: string, args: unknown): boolean;
  /** What a result's `details` and the call's arguments say of it, for the row they share. */
  note?(details: unknown, args: unknown): string | undefined;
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
  private readonly replies = new ReplyCalls(true);

  constructor(private readonly kind: CallKind) {}

  private readonly feed = new EntryFeed({
    restart: (entries) => this.restart(entries),
    next: (entry) => this.apply(entry),
  });
  private running = false;
  /** Whether the session was read yet: Pi may have made its rows before. */
  private begun = false;
  /** The calls a row told of that no entry has yet: those of the message that streams. */
  private readonly heard = new Set<string>();
  /** What the saved calls that have no result yet were given, for their notes. */
  private readonly args = new Map<string, unknown>();
  /** Calls a row told of that their message did not have in the end. */
  private readonly gone = new Set<string>();

  /**
   * A session began: it is read anew when a row next asks. Pi may have made
   * its rows before, so which are expanded stays known for those it shows.
   */
  attach(session: CallSession): void {
    this.feed.attach(session);
    this.begun = false;
    this.running = false;
    this.heard.clear();
    this.gone.clear();
  }

  /**
   * The chat was made anew from entries that may all be known, as `/tree`
   * does when it goes on to a later one: none of its rows streamed.
   */
  reread(): void {
    this.feed.reread();
    this.heard.clear();
    this.gone.clear();
  }

  dropped(callId: string): boolean {
    return this.gone.has(callId);
  }

  /** The model works on a reply, or no longer. */
  setRunning(running: boolean): void {
    if (running && !this.running) {
      this.sync();
      this.replies.begin();
    }
    this.running = running;
  }

  /** Whether the session ended before the call had a result: also while it works on another reply since. */
  lost(callId: string): boolean {
    this.sync();
    return this.replies.lost(callId, this.running);
  }

  toggle(callId: string): boolean {
    return this.replies.toggle(callId);
  }

  of(callId: string): CallGroup | undefined {
    this.sync();
    return this.replies.of(callId, this.running);
  }

  /** A result's note as its row gets it, before the entry that holds it is read. */
  noted(callId: string, details: unknown, args: unknown): void {
    this.replies.came(callId);
    this.replies.note(callId, this.noteOf(details, args));
  }

  /** What a result that came says of its call: at least that it came, where notes are kept. */
  private noteOf(details: unknown, args: unknown): string | undefined {
    const { note } = this.kind;
    return note ? (note(details, args) ?? "") : undefined;
  }

  drawn(callId: string, row: { expanded: boolean; waiting: boolean }): void {
    // Every row waits for its result as Pi makes it, one of a chat it
    // rebuilds too: only while a reply runs can it be a call that streams,
    // and then the entries are read first, which have all the others.
    this.sync();
    this.replies.expand(callId, row.expanded);
    this.replies.row(callId, row.waiting);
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
    this.args.clear();
    // Pi makes its rows anew after `/tree` and a compaction.
    if (this.begun) this.replies.renew();
    this.begun = true;
    const shown = new Set<string>();
    for (const entry of entries)
      for (const { id } of this.callsOf(entry)) shown.add(id);
    this.replies.clear((callId) => shown.has(callId) || this.heard.has(callId));
    for (const entry of entries) this.apply(entry);
    // What streams comes after all that is saved.
    for (const callId of this.heard) this.replies.call(callId);
  }

  private apply(entry: SessionEntry): void {
    if (parts(entry)) this.replies.part();
    if (entry.type !== "message") return;
    const { message } = entry;
    if (message.role === "assistant") {
      const calls = this.callsOf(entry);
      const saved = calls.map(({ id }) => id);
      if (this.kind.note)
        for (const call of calls) this.args.set(call.id, call.arguments);
      // Pi draws the calls of a reply that was cut off as failed.
      const cut =
        message.stopReason === "aborted" || message.stopReason === "error";
      for (const callId of saved) {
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
        this.replies.fail(callId);
      } else {
        this.replies.came(callId);
        this.replies.note(
          callId,
          this.noteOf(message.details, this.args.get(callId)),
        );
      }
      this.args.delete(callId);
    }
  }

  /** The calls of this kind a saved reply makes; an old one may have no content. */
  private callsOf(entry: SessionEntry): { id: string; arguments: unknown }[] {
    if (entry.type !== "message" || entry.message.role !== "assistant")
      return [];
    const content: unknown = entry.message.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) =>
      block?.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string" &&
      this.kind.counts(block.name, block.arguments)
        ? [block]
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
