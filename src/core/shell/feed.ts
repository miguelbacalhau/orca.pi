import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** What is read of a session: where it is, an entry, and what its chat shows. */
export type CallSession = Pick<
  ExtensionContext["sessionManager"],
  "getLeafId" | "getEntry" | "buildContextEntries"
>;

/** Who is told the entries of a session's chat, in the order they happened. */
export interface EntryReader {
  /** The chat was made anew, with these entries: forget what was read. */
  restart(entries: readonly SessionEntry[]): void;
  /** An entry that was saved since, after all that was read. */
  next(entry: SessionEntry): void;
}

/**
 * The entries Pi's own chat shows, for whoever draws rows that depend on
 * their neighbours: the record that `/resume`, `/reload`, `/tree` and a
 * compaction bring back. They are read when `sync` is called and the
 * session's leaf has moved since, and then only what is new, so a frame that
 * nothing changed for costs one comparison.
 */
export class EntryFeed {
  private session: CallSession | undefined;
  /** The leaf the entries were read up to; undefined before the first read. */
  private read: string | null | undefined;

  constructor(private readonly reader: EntryReader) {}

  /** A session began: it is read anew at the next `sync`. */
  attach(session: CallSession): void {
    this.session = session;
    this.read = undefined;
  }

  /** The chat was made anew from entries that may all be known, as `/tree` does. */
  reread(): void {
    this.read = undefined;
  }

  sync(): void {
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
    if (known) for (const entry of fresh.reverse()) this.reader.next(entry);
    else this.reader.restart(chronological(session, leaf));
    this.read = leaf;
  }
}

/** An `EntryFeed` of Pi's own chat: of each session as it begins, anew when `/tree` moves through it. */
export function followEntries(
  pi: Pick<ExtensionAPI, "on">,
  reader: EntryReader,
): EntryFeed {
  const feed = new EntryFeed(reader);
  pi.on("session_start", (_event, ctx) => feed.attach(ctx.sessionManager));
  pi.on("session_tree", () => feed.reread());
  return feed;
}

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
