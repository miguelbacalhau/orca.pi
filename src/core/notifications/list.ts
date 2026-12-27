import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { plainText, wordsCapped } from "../layout/api.ts";
import type { ModeContext } from "../modal/api.ts";
import type { ModeColor } from "../theme/api.ts";

/**
 * What waits for the user, as one list: the pure part. A notification is
 * what its source says is true now, and stays until that is so no more.
 * Whether the user has seen one is its source's to say too (`seen`): the
 * list only orders, counts and draws by it, and stores nothing.
 */

/** How much one asks of the user; the classes of the footer are in `CLASSES`. */
export type Urgency = "needs" | "failed" | "warning" | "finished" | "info";

/** The symbol and color an urgency draws in, so that it never rests on color alone. */
export const URGENCY: Record<Urgency, { symbol: string; color: ThemeColor }> = {
  needs: { symbol: "!", color: "warning" },
  failed: { symbol: "✕", color: "error" },
  warning: { symbol: "■", color: "warning" },
  finished: { symbol: "✓", color: "success" },
  info: { symbol: "·", color: "muted" },
};

/** Which comes first in the footer: what needs the user, what failed, the rest. */
const CLASSES: Urgency[][] = [
  ["needs"],
  ["failed"],
  ["warning", "finished", "info"],
];
const classOf = (urgency: Urgency): number =>
  CLASSES.findIndex((urgencies) => urgencies.includes(urgency));

export interface Notification {
  /** What it is of, the same for as long as it stays; one per source. */
  id: string;
  /** What it is about, as a row has room for it. */
  title: string;
  /** The same in a word or two, for the footer; the title where there is none. */
  name?: string;
  /** Why it is here. */
  reason: string;
  urgency: Urgency;
  /** Since when, in milliseconds; none where nothing says. */
  since?: number;
  /**
   * The user has seen it, and it is not over: it stays in the list and in
   * the count, drawn dim, and calls no more. Never said of what waits for
   * an answer.
   */
  seen?: boolean;
  /**
   * What it says now, by identity: another whenever it is of another event
   * or state, although the `id` is the same. A dismissal is for the one a
   * frame drew, and `dismiss` takes away no more than this one covers. None
   * where an id is never of two things.
   */
  revision?: string;
  /**
   * Opens it, for the key that was pressed in `mode`. Returns why it cannot
   * be opened from there, when it cannot.
   */
  open(mode: ModeContext): string | undefined;
  /** Dismisses it, through what its source has for that; absent when it cannot be. */
  dismiss?(mode: ModeContext): void;
  /** Why it cannot be dismissed, for one that cannot. */
  stays?: string;
}

/** Whoever has notifications: it says what they are now, and when that changed. */
export interface NotificationSource {
  /** One word, which a row begins with. */
  name: string;
  /** The color of its mode and of its rows in a chat. */
  color: ModeColor;
  list(): readonly Notification[];
  /** Has `listener` called whenever `list` would say something else; returns how to stop that. */
  follow(listener: () => void): () => void;
}

/** A notification in the list. */
export interface Listed extends Notification {
  /** Its source's `name` and `color`. */
  source: string;
  color: ModeColor;
  /** The source and the id: what it is in the whole list. */
  key: string;
}

/** One line of what anybody may have written, without what a terminal would obey. */
const oneLine = (text: string): string =>
  plainText(text).replace(/\s+/g, " ").trim();

/**
 * The list of what `sources` say: flat, what the user has not seen before
 * what they have, each the newest first, what has no time last, and
 * otherwise in the order it was given.
 */
export function listed(sources: readonly NotificationSource[]): Listed[] {
  return sources
    .flatMap((source) => {
      let items: readonly Notification[];
      try {
        items = source.list();
      } catch {
        // A source that fails has nothing to say; the others still do.
        items = [];
      }
      return items.map((item) => ({
        ...item,
        source: source.name,
        color: source.color,
        key: `${source.name}:${item.id}`,
      }));
    })
    .sort(
      (a, b) =>
        Number(a.seen === true) - Number(b.seen === true) ||
        (b.since ?? Number.NEGATIVE_INFINITY) -
          (a.since ?? Number.NEGATIVE_INFINITY),
    );
}

/** How much of a reason goes into the footer. */
const REASON_CAP = 200;

/** What the footer says of the list. */
export interface FooterStatus {
  /** The status: plain text, also for a client over RPC. */
  text: string;
  /** What it says instead on a narrow row, longest first. */
  shorter: string[];
  color: ThemeColor;
}

/**
 * The one status of `list`, the newest first; none for an empty one. How
 * many there are, then the newest of the highest class there is: what needs
 * the user, then what failed, then the rest, and all of that before
 * anything the user has seen. Only an unseen one of the first two has the
 * `!` and a color: what merely is there, or was seen, draws dim.
 */
export function footerStatus(
  list: readonly Listed[],
): FooterStatus | undefined {
  const unseen = list.filter((item) => !item.seen);
  const among = unseen.length ? unseen : list;
  const top = Math.min(...among.map((item) => classOf(item.urgency)));
  const first = among.find((item) => classOf(item.urgency) === top);
  if (!first) return undefined;
  const calls = top < 2 && !first.seen;
  const count = [calls ? "!" : "", list.length > 1 ? String(list.length) : ""]
    .filter(Boolean)
    .join(" ");
  const reason = wordsCapped(oneLine(first.reason), REASON_CAP);
  const name = oneLine(first.name ?? first.title);
  const named =
    list.length > 1 ? `${count} · ${name}` : [count, name].join(" ").trim();
  return {
    text: reason ? `${named}: ${reason}` : named,
    shorter: [
      ...(reason ? [named] : []),
      // The count stays longest, where there is one.
      ...(list.length > 1 ? [count] : []),
    ],
    color: calls ? URGENCY[first.urgency].color : "dim",
  };
}

/** How long ago `since` was at `now`, in a few characters: `4m`, `1h`, `3d`. */
export function age(since: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
