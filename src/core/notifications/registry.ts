import { type Listed, listed, type NotificationSource } from "./list.ts";

/**
 * The sources of this session and who follows the list. It lives as long
 * as this module instance: every session replacement imports the extension
 * anew, and each source registers again as its session starts. It keeps
 * nothing a source does not say, so nothing here has to outlive that.
 */

const sources = new Map<string, { source: NotificationSource; stop(): void }>();
const followers = new Set<() => void>();
/** The list as the sources last said it; asked of them again once one says that it changed. */
let cache: Listed[] | undefined;

const changed = (): void => {
  cache = undefined;
  for (const follower of [...followers])
    try {
      follower();
    } catch {
      // One that fails holds up no other.
    }
};

/**
 * Adds `source` to the list, in the place of one of the same name, and
 * follows it. Returns how to take it out again, which its owner does as
 * its session ends.
 */
export function registerSource(source: NotificationSource): () => void {
  sources.get(source.name)?.stop();
  const mine = { source, stop: source.follow(changed) };
  sources.set(source.name, mine);
  changed();
  return () => {
    if (sources.get(source.name) !== mine) return;
    mine.stop();
    sources.delete(source.name);
    changed();
  };
}

/**
 * What waits for the user now, as `listed` orders it. The sources are asked once
 * per change that one of them announced, so a frame may ask as often as it
 * likes: whatever makes a source's list another has to be said by it.
 */
export function notifications(): readonly Listed[] {
  cache ??= listed([...sources.values()].map(({ source }) => source));
  return cache;
}

/**
 * Has the sources asked anew, for a moment at which the user looks at the
 * list: what a source rests on may have changed without a word of it, as
 * records another Pi wrote.
 */
export function refreshNotifications(): void {
  changed();
}

/** Has `listener` called whenever the list may be another; returns how to stop that. */
export function followNotifications(listener: () => void): () => void {
  followers.add(listener);
  return () => {
    followers.delete(listener);
  };
}

/** What a mode is to select as it is entered next, by its name. */
const selections = new Map<string, string>();

/**
 * Has the mode `mode` select `id` when it is entered next: for whoever
 * opens a notification in the view its source has for it.
 */
export function selectIn(mode: string, id: string): void {
  selections.set(mode, id);
}
/** What the mode `mode` was asked to select, once. */
export function takeSelection(mode: string): string | undefined {
  const id = selections.get(mode);
  selections.delete(mode);
  return id;
}
