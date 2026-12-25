import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type CallGroup, type CallGroups, ReplyCalls } from "./groups.ts";

/** What is read of a session: where it is, an entry, and what its chat shows. */
export type CallSession = Pick<
  ExtensionContext["sessionManager"],
  "getLeafId" | "getEntry" | "buildContextEntries"
>;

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

  private session: CallSession | undefined;
  /** The leaf the entries were read up to; undefined before the first read. */
  private read: string | null | undefined;
  private running = false;
  /** The calls a row told of that no entry has yet: those of the message that streams. */
  private readonly heard = new Set<string>();
  /** Saved calls that no shell row told of yet, with whether their reply was cut off. */
  private readonly unclaimed = new Map<string, boolean>();
  /** Calls a row told of that their message did not have in the end. */
  private readonly gone = new Set<string>();

  /**
   * A session began: it is read anew when a row next asks. Pi may have made
   * its rows before, so which are expanded stays known for those it shows.
   */
  attach(session: CallSession): void {
    this.session = session;
    this.read = undefined;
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
    this.read = undefined;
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
    this.replies.note(callId, this.kind.note?.(details));
  }

  drawn(callId: string, row: { expanded: boolean; waiting: boolean }): void {
    this.replies.expand(callId, row.expanded);
    // Every row waits for its result as Pi makes it, one of a chat it
    // rebuilds too: only while a reply runs can it be a call that streams,
    // and then the entries are read first, which have all the others.
    // One that has a result was made, whatever its message came to hold.
    if (!row.waiting) this.heard.delete(callId);
    if (!this.running || !row.waiting) return;
    this.sync();
    if (this.replies.has(callId)) return;
    this.gone.delete(callId);
    // Its message was saved before Pi made the row: it is the reply's for good.
    const cut = this.unclaimed.get(callId);
    if (cut === undefined) this.heard.add(callId);
    else this.unclaimed.delete(callId);
    this.replies.call(callId);
    if (cut) this.replies.fail(callId);
  }

  private sync(): void {
    const session = this.session;
    if (!session) return;
    const leaf = session.getLeafId();
    if (leaf === this.read) return;
    const fresh: SessionEntry[] = [];
    let known = this.read !== undefined;
    for (let at = leaf; known && at !== this.read; ) {
      const entry = at === null ? undefined : session.getEntry(at);
      // Not below what was read: another branch. A summary: the chat is cut.
      if (
        !entry ||
        entry.type === "compaction" ||
        entry.type === "branch_summary"
      )
        known = false;
      else {
        fresh.push(entry);
        at = entry.parentId;
      }
    }
    if (known) for (const entry of fresh.reverse()) this.apply(entry, true);
    else {
      this.unclaimed.clear();
      const entries = chronological(session, leaf);
      const shown = new Set<string>();
      for (const entry of entries)
        for (const callId of this.callsOf(entry)) shown.add(callId);
      this.replies.clear(
        (callId) => shown.has(callId) || this.heard.has(callId),
      );
      for (const entry of entries) this.apply(entry, false);
      // What streams comes after all that is saved.
      for (const callId of this.heard) this.replies.call(callId);
    }
    this.read = leaf;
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
      for (const callId of this.heard)
        if (!saved.includes(callId)) {
          this.replies.remove(callId);
          this.gone.add(callId);
        }
      this.heard.clear();
    } else if (message.role === "toolResult") {
      // Of a call that is none of these, both do nothing.
      if (message.isError) this.replies.fail(message.toolCallId);
      else
        this.replies.note(
          message.toolCallId,
          this.kind.note?.(message.details),
        );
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

/**
 * What the chat shows, in the order it happened. Pi puts the last compaction
 * first, for the model; its live chat has the summary where the compaction
 * was, between what was kept and what followed, and so do the rows here: the
 * calls on either side are two replies' whether the chat is live or resumed.
 */
function chronological(
  session: CallSession,
  leaf: string | null,
): SessionEntry[] {
  const [first, ...kept] = session.buildContextEntries();
  if (!first) return [];
  if (first.type !== "compaction") return [first, ...kept];
  const after = new Set<string>();
  for (let at = leaf; at !== null && at !== first.id; ) {
    after.add(at);
    at = session.getEntry(at)?.parentId ?? null;
  }
  const from = kept.findIndex((entry) => after.has(entry.id));
  const cut = from < 0 ? kept.length : from;
  return [...kept.slice(0, cut), first, ...kept.slice(cut)];
}
