/**
 * Which of the model's calls of one kind (its shell commands, its reads of
 * files) belong to one reply, so that a reply leaves one row for them however
 * many there were. A reply is what the model does
 * between two messages that are put to it: whoever knows the conversation
 * (`session.ts` for Pi's own chat, `core/subagents`' view for another's) tells
 * a `ReplyCalls` of those and of the calls, in the order they were made.
 */

/** Where a shell call stands among those of its reply. */
export interface CallGroup {
  /** The commands of the reply so far, this one included. */
  count: number;
  /** Those of them that failed. */
  failed: number;
  /** Whether it is the last of them, which carries the reply's row. */
  last: boolean;
  /** Whether the reply still goes on. */
  working: boolean;
  /** Whether a row of the group was opened: then every call draws itself. */
  open: boolean;
  /**
   * What each call of the reply came to, in their order, where whoever
   * groups them keeps that (`ReplyCalls.note`); undefined for one without.
   */
  notes?: readonly (string | undefined)[];
}

/** What a shell call's row asks of whoever groups them. */
export interface CallGroups {
  /** Undefined for a call nobody told of: it is a row of its own. */
  of(callId: string): CallGroup | undefined;
  /**
   * Hears how a call's row is drawn: whether it is expanded, and whether it
   * still waits for a result, which only a call of the running reply does.
   */
  drawn?(callId: string, row: { expanded: boolean; waiting: boolean }): void;
  /**
   * Whether the call was never made after all, as one of a reply that was
   * tried again: a row the chat still holds for it draws nothing.
   */
  dropped?(callId: string): boolean;
  /**
   * Hears a result's `details` as its row gets them, which is before a
   * session's entry holds them: what `notes` then say of the call.
   */
  noted?(callId: string, details: unknown): void;
}

interface Reply {
  calls: string[];
  failed: number;
  /** How many of them have a note. */
  noted: number;
  /** Its rows that are expanded. */
  expanded: number;
}

interface Member {
  reply: Reply;
  at: number;
  failed: boolean;
  note?: string;
}

/** The shell calls of a conversation, by reply. */
export class ReplyCalls {
  private readonly members = new Map<string, Member>();
  /** The rows that are expanded, of calls told of or not yet. */
  private readonly expanded = new Set<string>();
  /** The reply the next call belongs to; none after a message. */
  private current: Reply | undefined;

  /** A message was put to the model: the next call begins a reply's row. */
  part(): void {
    this.current = undefined;
  }

  /** A shell call of the current reply. One told of before stays where it is. */
  call(callId: string): void {
    if (this.members.has(callId)) return;
    this.current ??= { calls: [], failed: 0, noted: 0, expanded: 0 };
    const reply = this.current;
    this.members.set(callId, { reply, at: reply.calls.length, failed: false });
    reply.calls.push(callId);
    if (this.expanded.has(callId)) reply.expanded++;
  }

  /** The call failed. */
  fail(callId: string): void {
    const member = this.members.get(callId);
    if (!member || member.failed) return;
    member.failed = true;
    member.reply.failed++;
  }

  /** What the call came to, in a line, for the row its reply's calls share. */
  note(callId: string, note: string | undefined): void {
    const member = this.members.get(callId);
    if (!member || note === undefined) return;
    if (member.note === undefined) member.reply.noted++;
    member.note = note;
  }

  /** The call was never made after all: the others of its reply close up. */
  remove(callId: string): void {
    const member = this.members.get(callId);
    if (!member) return;
    const { reply } = member;
    this.members.delete(callId);
    reply.calls.splice(member.at, 1);
    if (member.failed) reply.failed--;
    if (member.note !== undefined) reply.noted--;
    if (this.expanded.has(callId)) reply.expanded--;
    for (let at = member.at; at < reply.calls.length; at++) {
      const later = this.members.get(reply.calls[at] ?? "");
      if (later) later.at = at;
    }
  }

  /** Whether the call's own row is expanded. */
  expand(callId: string, expanded: boolean): void {
    if (this.expanded.has(callId) === expanded) return;
    if (expanded) this.expanded.add(callId);
    else this.expanded.delete(callId);
    const member = this.members.get(callId);
    if (member) member.reply.expanded += expanded ? 1 : -1;
  }

  has(callId: string): boolean {
    return this.members.has(callId);
  }

  /** `running`: whether the conversation's last reply still goes on. */
  of(callId: string, running: boolean): CallGroup | undefined {
    const member = this.members.get(callId);
    if (!member) return undefined;
    const { reply, at } = member;
    const last = at === reply.calls.length - 1;
    return {
      count: reply.calls.length,
      failed: reply.failed,
      last,
      working: running && reply === this.current,
      open: reply.expanded > 0,
      // Only the row that says them needs them: no other pays for the walk.
      ...(last && reply.noted > 0
        ? { notes: reply.calls.map((id) => this.members.get(id)?.note) }
        : {}),
    };
  }

  /** Forgets every call, and the expanded rows of those `kept` does not name. */
  clear(kept?: (callId: string) => boolean): void {
    this.members.clear();
    this.current = undefined;
    for (const callId of this.expanded)
      if (!kept?.(callId)) this.expanded.delete(callId);
  }
}
