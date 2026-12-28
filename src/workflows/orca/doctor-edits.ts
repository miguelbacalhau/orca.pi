import {
  candidateBody,
  scriptChange,
  splitSetup,
} from "../../core/provision/api.ts";
import {
  type CheckEdits,
  type ChecksRead,
  checkEdits,
  checksIn,
  checksRecord,
  type RepoCheck,
  sameCheck,
  sameChecks,
  sameOrder,
} from "./checks.ts";
import { type Installed, type LineEdits, setupRecord } from "./installed.ts";

/**
 * What the user changed in the installed setup script and checks since Orca
 * proposed them, and what of that a new proposal would undo. Orca works out
 * both itself: the setup agent is told of the edits, and whether it kept them
 * is no matter of its word.
 */

/** One line of a diff: in both texts, only in the one before, or only in the one after. */
interface DiffLine {
  op: " " | "-" | "+";
  line: string;
}

function diffLines(before: string, after: string): DiffLine[] {
  const a = before.replace(/\n$/, "").split("\n");
  const b = after.replace(/\n$/, "").split("\n");
  // Longest common subsequence table, from the end.
  const lcs = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] =
        a[i] === b[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ op: " ", line: a[i] });
      i++;
      j++;
    } else if (
      j < b.length &&
      (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])
    ) {
      lines.push({ op: "+", line: b[j] });
      j++;
    } else {
      lines.push({ op: "-", line: a[i] });
      i++;
    }
  }
  return lines;
}

/**
 * A line diff of `before` against `after`, every line kept, `-`/`+`/space
 * prefixed: the user's hand edits to an installed script stay visible.
 */
export function lineDiff(before: string, after: string): string {
  return diffLines(before, after)
    .map(({ op, line }) => `${op} ${line}`)
    .join("\n");
}

/**
 * What the user changed, by file: absent for a file that is not there, and
 * `unknown` where nobody can tell, which is never "nothing".
 */
export interface HandEdits {
  /**
   * The body as Orca proposed it last and as it is, and by how many the user
   * has more or fewer of a line, from between those two and from before.
   */
  setup?: "unknown" | { proposed: string; installed: string; lines: LineEdits };
  checks?: "unknown" | CheckEdits;
}

const clamp = (value: number, least: number, most: number): number =>
  Math.min(most, Math.max(least, value));

/** How often each line is in `text`. */
function counts(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  for (const line of text.split("\n"))
    lines.set(line, (lines.get(line) ?? 0) + 1);
  return lines;
}

/**
 * By how many the user has more or fewer of each line in `installed` than in
 * `proposed`, on top of what they had `before`. So one that they took back,
 * or only moved, is no edit. Blank lines are nobody's.
 */
export function lineEdits(
  proposed: string,
  installed: string,
  before: LineEdits = [],
): LineEdits {
  const by = new Map(before.map((edit) => [edit.line, edit.by]));
  const add = (line: string, count: number) =>
    by.set(line, (by.get(line) ?? 0) + count);
  for (const [line, count] of counts(installed)) add(line, count);
  for (const [line, count] of counts(proposed)) add(line, -count);
  return [...by]
    .filter(([line, by]) => by !== 0 && line.trim() !== "")
    .map(([line, by]) => ({ line, by }));
}

/** `edits` of the checks after those the user had made `before`: what they did to a check last counts. */
export function editsAfter(
  before: Omit<CheckEdits, "reordered"> | undefined,
  edits: CheckEdits,
): CheckEdits {
  if (before === undefined) return edits;
  const touched = new Set(
    [
      ...edits.added,
      ...edits.removed,
      ...edits.changed.map(({ to }) => to),
    ].map(({ id }) => id),
  );
  const left = (check: RepoCheck) => !touched.has(check.id);
  return {
    ...edits,
    added: [...before.added.filter(left), ...edits.added],
    removed: [...before.removed.filter(left), ...edits.removed],
    changed: [...before.changed.filter(({ to }) => left(to)), ...edits.changed],
  };
}

/** Reads what the user changed in the installed script `current` and the checks `installed`. */
export function readHandEdits(
  root: string,
  current: string | null,
  installed: ChecksRead,
): HandEdits {
  const edits: HandEdits = {};
  if (current !== null) {
    const record = setupRecord(root, current);
    if (record?.proposed === undefined) edits.setup = "unknown";
    else {
      const proposed = splitSetup(record.proposed).body;
      const installed = splitSetup(current).body;
      edits.setup = {
        proposed,
        installed,
        lines: lineEdits(proposed, installed, record.lines),
      };
    }
  }
  if (installed.state !== "absent") {
    const record =
      installed.state === "valid"
        ? checksRecord(root, installed.file)
        : undefined;
    const proposed = checksIn(record?.proposed);
    edits.checks =
      proposed === undefined || installed.state !== "valid"
        ? "unknown"
        : editsAfter(
            record?.checks,
            checkEdits(proposed, installed.file.checks),
          );
  }
  return edits;
}

/** `edits` as the setup agent is told of them. */
export function editsForAgent({ setup, checks }: HandEdits): object {
  const lines = (edits: LineEdits, sign: number) =>
    edits.flatMap(({ line, by }) =>
      Array<string>(Math.max(0, by * sign)).fill(line),
    );
  const none = (one: CheckEdits) =>
    one.added.length + one.removed.length + one.changed.length === 0 &&
    !one.reordered;
  return {
    ...(setup === undefined
      ? {}
      : {
          setup:
            setup === "unknown"
              ? setup
              : setup.proposed === setup.installed && setup.lines.length === 0
                ? "none"
                : {
                    added: lines(setup.lines, 1),
                    removed: lines(setup.lines, -1),
                    ...(setup.proposed === setup.installed
                      ? {}
                      : { diff: lineDiff(setup.proposed, setup.installed) }),
                  },
        }),
    ...(checks === undefined
      ? {}
      : { checks: checks !== "unknown" && none(checks) ? "none" : checks }),
  };
}

/** What of the user's edits a proposal does not keep. */
export interface Undone {
  /** Lines they added that are gone, removed that are back, and moved that are moved back. */
  lost: string[];
  back: string[];
  moved: string[];
  checks: UndoneCheck[];
  /** They put the checks in another order, which is not the one proposed. */
  reordered: boolean;
  /** The installed files that would change, of which nobody can tell what was edited. */
  unknown: ("setup" | "checks")[];
}
export type UndoneCheck =
  /** One they removed, proposed again: `check` as it is proposed. */
  | { how: "back"; check: RepoCheck }
  /** One they added or changed, which is not proposed any more. */
  | { how: "lost"; check: RepoCheck }
  /** One they added or changed, proposed as another one. */
  | { how: "altered"; check: RepoCheck; to: RepoCheck };

/**
 * The lines of the user's `edits` that `next` undoes. They are told by how
 * often each is there, so that a line which only comes to lie elsewhere for
 * what else is new around it is not called gone.
 */
function undoneLines(
  {
    proposed,
    installed,
    lines,
  }: Exclude<HandEdits["setup"], "unknown" | undefined>,
  next: string,
): Pick<Undone, "lost" | "back" | "moved"> {
  const [was, is, will] = [proposed, installed, next].map(counts);
  const more = (line: string) => (will.get(line) ?? 0) - (is.get(line) ?? 0);
  // One that the user moved since the last proposal is moved back when it is
  // on the other side again of a line that they put it past: told of lines
  // that are there once, since of others nobody can say which is which.
  const single = (line: string) =>
    [was, is, will].every((count) => count.get(line) === 1);
  const [before, now, then] = [proposed, installed, next].map((text) => {
    const lines = text.split("\n");
    return (a: string, b: string) => lines.indexOf(a) < lines.indexOf(b);
  });
  const others = [...is.keys()].filter(single);
  return {
    lost: lines
      .filter(({ line, by }) => by > 0 && more(line) < 0)
      .map(({ line }) => line),
    back: lines
      .filter(({ line, by }) => by < 0 && more(line) > 0)
      .map(({ line }) => line),
    moved: diffLines(proposed, installed)
      .filter(({ op, line }) => op === "+" && single(line))
      .map(({ line }) => line)
      .filter((line) =>
        others.some(
          (other) =>
            other !== line &&
            before(line, other) !== now(line, other) &&
            then(line, other) !== now(line, other),
        ),
      ),
  };
}

/** Those of `next` that the user had removed, each with the one removal it undoes. */
function broughtBack(
  { removed }: Pick<CheckEdits, "removed">,
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): { check: RepoCheck; removal: RepoCheck }[] {
  const there = new Set(installed.map(({ id }) => id));
  const sameLine = (a: RepoCheck, b: RepoCheck) =>
    a.run.trim() === b.run.trim();
  const goesOn = (one: RepoCheck, list: readonly RepoCheck[]) =>
    list.some((other) => other.id === one.id && sameLine(other, one));
  // Under another name it is the same check by the line it runs, be that the
  // name of a check that is there. One that is there may have another name
  // too, so each of those accounts for one proposed with its line and no more.
  const renamed = installed.filter((one) => !goesOn(one, next));
  const more = next.filter((check) => {
    if (goesOn(check, installed)) return false;
    const was = renamed.findIndex((one) => sameLine(one, check));
    if (was !== -1) renamed.splice(was, 1);
    return was === -1;
  });
  // By its name first, so that one that returns under another name is never
  // taken for one that returns under its own.
  const left = [...removed];
  const undoes = new Map<RepoCheck, RepoCheck>();
  const match = (check: RepoCheck, is: (one: RepoCheck) => boolean) => {
    const at = undoes.has(check) ? -1 : left.findIndex(is);
    if (at !== -1) undoes.set(check, left.splice(at, 1)[0]);
  };
  for (const check of next)
    if (!there.has(check.id)) match(check, (one) => one.id === check.id);
  for (const check of more) match(check, (one) => sameLine(one, check));
  return next.flatMap((check) => {
    const removal = undoes.get(check);
    return removal ? [{ check, removal }] : [];
  });
}

/** The checks of the user's `edits` to `installed` that `next` undoes. */
function undoneChecks(
  edits: CheckEdits,
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): UndoneCheck[] {
  const there = new Set(installed.map(({ id }) => id));
  const fresh = next.filter(({ id }) => !there.has(id));
  const back = broughtBack(edits, installed, next).map(({ check }) => check);
  const theirs = [...edits.added, ...edits.changed.map(({ to }) => to)];
  return [
    ...back.map((check) => ({ how: "back" as const, check })),
    ...theirs.flatMap((check): UndoneCheck[] => {
      const to =
        next.find(({ id }) => id === check.id) ??
        fresh.find((one) => one.run === check.run && !back.includes(one));
      if (to === undefined) return [{ how: "lost", check }];
      return sameCheck(check, to) ? [] : [{ how: "altered", check, to }];
    }),
  ];
}

/** What installing `candidate` (null for a script that is kept) and `next` would undo of `edits`. */
export function undoneBy(
  edits: HandEdits,
  current: string | null,
  installed: readonly RepoCheck[] | null,
  candidate: string | null,
  next: readonly RepoCheck[],
): Undone {
  const undone: Undone = {
    lost: [],
    back: [],
    moved: [],
    checks: [],
    reordered: false,
    unknown: [],
  };
  if (candidate !== null && current !== null) {
    if (edits.setup === "unknown") {
      const { before, after } = scriptChange(current, candidate);
      if (before !== after) undone.unknown.push("setup");
    } else if (edits.setup)
      Object.assign(undone, undoneLines(edits.setup, candidateBody(candidate)));
  }
  // Without a check that passed none is proposed, and the installed ones stay.
  if (next.length > 0) {
    if (edits.checks === "unknown") {
      if (installed === null || !sameChecks(installed, next))
        undone.unknown.push("checks");
    } else if (edits.checks) {
      undone.checks = undoneChecks(edits.checks, installed ?? [], next);
      undone.reordered =
        edits.checks.reordered === true && !sameOrder(installed ?? [], next);
    }
  }
  return undone;
}

/**
 * What the record of an install of the script `next` carries on of the
 * user's `edits`: all that `next` leaves of them. What it undoes is over,
 * since they approved that with the notice before them.
 */
export function linesCarried(
  edits: HandEdits["setup"],
  next: string,
): Pick<Installed, "lines"> {
  if (edits === undefined || edits === "unknown") return {};
  const [is, will] = [edits.installed, next].map(counts);
  const lines = edits.lines
    .map(({ line, by }) => {
      const left = by + (will.get(line) ?? 0) - (is.get(line) ?? 0);
      // More of what they added, or less of what they removed, is Orca's.
      return {
        line,
        by: by > 0 ? clamp(left, 0, by) : clamp(left, by, 0),
      };
    })
    .filter(({ by }) => by !== 0);
  return lines.length === 0 ? {} : { lines };
}

/** The same of the checks `next` in the place of those `installed`. */
export function checksCarried(
  edits: HandEdits["checks"],
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): Pick<Installed, "checks"> {
  if (edits === undefined || edits === "unknown") return {};
  const stays = (check: RepoCheck) => next.some((one) => sameCheck(one, check));
  const added = edits.added.filter(stays);
  const changed = edits.changed.filter(({ to }) => stays(to));
  const back = broughtBack(edits, installed, next);
  const removed = edits.removed.filter(
    (one) => !back.some(({ removal }) => removal === one),
  );
  return added.length + changed.length + removed.length === 0
    ? {}
    : { checks: { added, removed, changed } };
}
