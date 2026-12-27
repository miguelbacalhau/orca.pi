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
  /** Those of a reply that is over of which no result ever came: nobody knows what they did. */
  missing?: number;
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
   * The user clicked on the call's row: its reply's open, or all of them
   * close. False for a call nobody told of. Absent where nobody clicks.
   */
  toggle?(callId: string): boolean;
  /**
   * Whether the call was never made after all, as one of a reply that was
   * tried again: a row the chat still holds for it draws nothing.
   */
  dropped?(callId: string): boolean;
  /**
   * Hears a result's `details` and the call's arguments as its row gets
   * them, which is before a session's entry holds them: what `notes` then say
   * of the call.
   */
  noted?(callId: string, details: unknown, args: unknown): void;
}

interface Reply {
  calls: string[];
  /** What a click made of it since a row of it was last expanded or folded. */
  clicked?: boolean | undefined;
  /** What was last said of it (`of`), good until something of it changes. */
  said?: Said | undefined;
}

/** What is said of a reply: to its last call, and to the others. */
interface Said {
  working: boolean;
  lastId: string | undefined;
  last: CallGroup;
  other: CallGroup;
}

interface Member {
  reply: Reply;
  /** How it ended, as far as anybody knows. */
  end?: "failed" | "came";
  note?: string;
}

/** The shell calls of a conversation, by reply. */
export class ReplyCalls {
  private readonly members = new Map<string, Member>();
  /** The rows that are expanded, of calls told of or not yet. */
  private readonly expanded = new Set<string>();
  /** What a click made of the replies of calls that were forgotten to be read anew. */
  private readonly clicked = new Map<string, boolean>();
  /** The rows that were told of, and whether each still waits to be told of its result. */
  private readonly rows = new Map<string, boolean>();
  /** Whether the chat is made anew: the rows told of so far are gone as the next one is. */
  private stale = false;
  /** The reply the next call belongs to; none after a message. */
  private current: Reply | undefined;
  /** The last reply of the runs before, until this one adds a call to it. */
  private idle: Reply | undefined;

  /**
   * `byRow`: a call is one of its reply's only where its own row says so
   * (`row`), for a chat in which others may draw some of them. One that ended
   * without its row being told is drawn by another, whatever drew it before:
   * the reply's row is not that one's to say, or a failure would be nowhere.
   */
  constructor(private readonly byRow = false) {}

  /** A message was put to the model: the next call begins a reply's row. */
  part(): void {
    this.current = undefined;
  }

  /** The model begins to work: what it did before is over, until it goes on with that very reply. */
  begin(): void {
    this.idle = this.current;
    this.changed(this.current);
  }

  /** A shell call of the current reply. One told of before stays where it is. */
  call(callId: string): void {
    if (this.members.has(callId)) return;
    this.current ??= { calls: [] };
    const reply = this.current;
    this.idle = undefined;
    this.members.set(callId, { reply });
    reply.calls.push(callId);
    reply.clicked ??= this.clicked.get(callId);
    this.changed(reply);
  }

  /** The call failed. */
  fail(callId: string): void {
    this.end(callId, "failed");
  }

  /** The call went well. */
  came(callId: string): void {
    if (this.members.get(callId)?.end === undefined) this.end(callId, "came");
  }

  private end(callId: string, end: "failed" | "came"): void {
    const member = this.members.get(callId);
    if (!member || member.end === end) return;
    member.end = end;
    this.changed(member.reply);
  }

  /** What the call came to, in a line, for the row its reply's calls share. */
  note(callId: string, note: string | undefined): void {
    const member = this.members.get(callId);
    if (!member || note === undefined || member.note === note) return;
    member.note = note;
    this.changed(member.reply);
  }

  /** The call was never made after all: the others of its reply close up. */
  remove(callId: string): void {
    const reply = this.members.get(callId)?.reply;
    if (!reply) return;
    this.members.delete(callId);
    reply.calls.splice(reply.calls.indexOf(callId), 1);
    this.changed(reply);
  }

  /**
   * The call's own row was made, `waits` for a result, or was told of it. One
   * that was told is not made to wait by an export, which asks for it again.
   */
  row(callId: string, waits: boolean): void {
    if (this.stale) this.rows.clear();
    this.stale = false;
    const known = this.rows.get(callId);
    if (known === false || known === waits) return;
    this.rows.set(callId, waits);
    this.changed(this.members.get(callId)?.reply);
  }

  /** Whether the call's own row is expanded. */
  expand(callId: string, expanded: boolean): void {
    if (this.expanded.has(callId) === expanded) return;
    if (expanded) this.expanded.add(callId);
    else this.expanded.delete(callId);
    const reply = this.members.get(callId)?.reply;
    if (!reply) return;
    reply.clicked = undefined;
    this.changed(reply);
  }

  /**
   * A click on a row of the reply: whatever row of it was expanded, an open
   * reply closes and a closed one opens, until a row is told otherwise.
   */
  toggle(callId: string): boolean {
    const reply = this.members.get(callId)?.reply;
    if (!reply) return false;
    reply.clicked = !this.open(reply);
    this.changed(reply);
    return true;
  }

  has(callId: string): boolean {
    return this.members.has(callId);
  }

  /** Whether the call has no result and gets none, as its reply is over (`running` as for `of`). */
  lost(callId: string, running: boolean): boolean {
    const member = this.members.get(callId);
    return (
      member !== undefined &&
      member.end === undefined &&
      !this.working(member.reply, running)
    );
  }

  /**
   * `running`: whether the conversation's last reply still goes on. The same
   * object is returned for as long as it says the same, since each frame asks.
   */
  of(callId: string, running: boolean): CallGroup | undefined {
    const member = this.members.get(callId);
    if (!member || !this.counts(callId, member)) return undefined;
    const { reply } = member;
    const working = this.working(reply, running);
    if (reply.said?.working !== working) reply.said = this.say(reply, working);
    const { said } = reply;
    return said.lastId === callId ? said.last : said.other;
  }

  /** The chat is made anew, and so all its rows: whoever drew one before may not draw it again. */
  renew(): void {
    this.stale = true;
  }

  /** Forgets every call, and what was told of the rows of those `kept` does not name. */
  clear(kept?: (callId: string) => boolean): void {
    this.clicked.clear();
    for (const [callId, { reply }] of this.members)
      if (reply.clicked !== undefined && kept?.(callId))
        this.clicked.set(callId, reply.clicked);
    this.members.clear();
    this.current = undefined;
    this.idle = undefined;
    for (const callId of this.expanded)
      if (!kept?.(callId)) this.expanded.delete(callId);
    for (const callId of this.rows.keys())
      if (!kept?.(callId)) this.rows.delete(callId);
  }

  private changed(reply: Reply | undefined): void {
    if (reply) reply.said = undefined;
  }

  private working(reply: Reply, running: boolean): boolean {
    return running && reply === this.current && reply !== this.idle;
  }

  private open({ clicked, calls }: Reply): boolean {
    return clicked ?? calls.some((callId) => this.expanded.has(callId));
  }

  private counts(callId: string, { end }: Member): boolean {
    if (!this.byRow) return true;
    const waits = this.rows.get(callId);
    return waits !== undefined && !(waits && end !== undefined);
  }

  /** Once per change of the reply, not once per call of it. */
  private say(reply: Reply, working: boolean): Said {
    const counted = reply.calls.flatMap((callId) => {
      const member = this.members.get(callId);
      return member && this.counts(callId, member) ? [{ callId, member }] : [];
    });
    const ended = (end: Member["end"]) =>
      counted.filter(({ member }) => member.end === end).length;
    const missing = working ? 0 : ended(undefined);
    const other: CallGroup = {
      count: counted.length,
      failed: ended("failed"),
      ...(missing ? { missing } : {}),
      last: false,
      working,
      open: this.open(reply),
    };
    const notes = counted.map(({ member }) => member.note);
    return {
      working,
      lastId: counted.at(-1)?.callId,
      other,
      last: {
        ...other,
        last: true,
        ...(notes.some((note) => note !== undefined) ? { notes } : {}),
      },
    };
  }
}
