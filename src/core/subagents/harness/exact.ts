/**
 * The one rule of an exact launch (`HarnessRequest.exact`), for every
 * adapter: it runs the model it was asked for or fails. So it launches only
 * where that model can be pinned (`exactModel`), and each reply of its main
 * conversation is held to it (`sameModel`), a later one and a retry's as the
 * first: a harness or a provider may fall back to another model at any of
 * them, and says so only in what the reply reports. So the rule holds as
 * far as the harness reports who answered: what it does not say (as pi for
 * some of its provider clients) is not caught.
 */
import type { HarnessLaunch } from "./types.ts";

/** The model an exact launch is held to. Throws where it names none. */
export function exactModel(request: HarnessLaunch, harness: string): string {
  if (request.model === undefined)
    throw new Error(
      `an exact launch on ${harness} needs a model: its harness's own choice cannot be held to one`,
    );
  return request.model;
}

/** The grants with which an agent changes something. */
const WRITES = new Set(["bash", "edit", "write"]);

/**
 * Whether an exact launch only reads: then it changes nothing, so nothing of
 * the project's runs for it (a hook, a package pi would install), and it is
 * offered no way to do more than it was asked, as a skill is. One that writes
 * is an agent like any that does, but for its model.
 */
export const bare = ({
  exact,
  tools,
}: Pick<HarnessLaunch, "exact" | "tools">): boolean =>
  exact === true && tools?.some((tool) => WRITES.has(tool)) === false;

/** What a provider may add to a model's id when it reports it: a window, a snapshot's date. */
const WINDOW = /\[[^\]]*\]$/;
const DATED = /[-@](\d{8}|\d{4}-\d{2}-\d{2})$/;

/** One id, but for the route a gateway puts before it (`openai/gpt-5.5` for `gpt-5.5`). */
const routed = (a: string, b: string): boolean =>
  a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

/**
 * Whether `reported`, the id a reply says it came from, is the model
 * `asked` names. It is where the two are one id but for a `[1m]`-like
 * window, for a gateway's route, or for the date of the snapshot that
 * answers to an undated name. A date that was asked for is part of the
 * name: another snapshot is another model. Whatever else differs is one
 * too: a name that cannot be told apart from a fallback's counts as one,
 * since a failed call can be asked again and a wrong attribution cannot be
 * seen.
 */
export function sameModel(asked: string, reported: string): boolean {
  const [a, r] = [asked.replace(WINDOW, ""), reported.replace(WINDOW, "")];
  return routed(a, r) || (!DATED.test(a) && routed(a, r.replace(DATED, "")));
}

/** What an exact launch that met another model fails with. */
export function ranAnother(asked: string, reported: string): string {
  return `${reported} answered where ${asked} was asked for, so the run was stopped and its answer dropped`;
}
