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
   * The body as Orca proposed it last and as it is, and every line that the
   * user added or removed: between those two, and before. Each has how often
   * the script had it then.
   */
  setup?: "unknown" | ({ proposed: string; installed: string } & LineEdits);
  checks?: "unknown" | CheckEdits;
}

/** How often a line is in `text`. */
function countIn(text: string): (line: string) => number {
  const lines = new Map<string, number>();
  for (const line of text.split("\n"))
    lines.set(line, (lines.get(line) ?? 0) + 1);
  return (line) => lines.get(line) ?? 0;
}

/**
 * The lines the user changed from `proposed` to `installed`, after those
 * they had changed `before`. What they did to a line last is what counts of
 * it. Blank lines are nobody's edit.
 */
export function lineEdits(
  proposed: string,
  installed: string,
  before: LineEdits = { added: [], removed: [] },
): LineEdits {
  const is = countIn(installed);
  const edit = diffLines(proposed, installed).filter(
    ({ op, line }) => op !== " " && line.trim() !== "",
  );
  const touched = new Set(edit.map(({ line }) => line));
  const all = (op: DiffLine["op"], earlier: LineEdits["added"]) => [
    ...earlier.filter(({ line }) => !touched.has(line)),
    ...[
      ...new Set(edit.filter((one) => one.op === op).map(({ line }) => line)),
    ].map((line) => ({ line, count: is(line) })),
  ];
  return { added: all("+", before.added), removed: all("-", before.removed) };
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
        ...lineEdits(proposed, installed, record.lines),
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
              : setup.proposed === setup.installed &&
                  setup.added.length + setup.removed.length === 0
                ? "none"
                : {
                    added: setup.added.map(({ line }) => line),
                    removed: setup.removed.map(({ line }) => line),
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
  edits: { proposed: string; installed: string } & LineEdits,
  next: string,
): Pick<Undone, "lost" | "back" | "moved"> {
  const { proposed, installed } = edits;
  const [was, is, will] = [proposed, installed, next].map(countIn);
  // One that the user moved since the last proposal is both added and
  // removed. It is moved back when it is on the other side again of a line
  // that they put it past: told of lines that are there once, since of others
  // nobody can say which is which.
  const removed = new Set(edits.removed.map(({ line }) => line));
  const single = (line: string) =>
    was(line) === 1 && is(line) === 1 && will(line) === 1;
  const [before, now, then] = [proposed, installed, next].map((text) => {
    const lines = text.split("\n");
    return (a: string, b: string) => lines.indexOf(a) < lines.indexOf(b);
  });
  const others = [...new Set(installed.split("\n"))].filter(single);
  const names = (lines: LineEdits["added"]) => lines.map(({ line }) => line);
  return {
    lost: names(edits.added.filter(({ line, count }) => will(line) < count)),
    back: names(edits.removed.filter(({ line, count }) => will(line) > count)),
    moved: names(edits.added).filter(
      (line) =>
        removed.has(line) &&
        single(line) &&
        others.some(
          (other) =>
            other !== line &&
            before(line, other) !== now(line, other) &&
            then(line, other) !== now(line, other),
        ),
    ),
  };
}

/** Those of `next` that the user had removed. */
function broughtBack(
  { removed }: Pick<CheckEdits, "removed">,
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): RepoCheck[] {
  const there = new Set(installed.map(({ id }) => id));
  const lines = new Set(installed.map(({ run }) => run));
  // Under another name it is the same check by the line it runs, be that the
  // name of a check that is there.
  return next.filter(({ id, run }) =>
    removed.some(
      (one) =>
        (one.id === id && !there.has(id)) ||
        (one.run === run && !lines.has(run)),
    ),
  );
}

/** The checks of the user's `edits` to `installed` that `next` undoes. */
function undoneChecks(
  edits: CheckEdits,
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): UndoneCheck[] {
  const there = new Set(installed.map(({ id }) => id));
  const fresh = next.filter(({ id }) => !there.has(id));
  const back = broughtBack(edits, installed, next);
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

/** Most edits of one kind that a record carries on: the newest. */
const CARRIED = 500;

/**
 * What the record of an install of the script `next` carries on of the
 * user's `edits`: every one that `next` leaves as they have it. One that it
 * undoes is over, since they approved that with the notice before them.
 */
export function linesCarried(
  edits: HandEdits["setup"],
  next: string,
): Pick<Installed, "lines"> {
  if (edits === undefined || edits === "unknown") return {};
  const will = countIn(next);
  const added = edits.added.filter(({ line, count }) => will(line) >= count);
  const removed = edits.removed.filter(
    ({ line, count }) => will(line) <= count,
  );
  return added.length + removed.length === 0
    ? {}
    : {
        lines: {
          added: added.slice(-CARRIED),
          removed: removed.slice(-CARRIED),
        },
      };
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
  const removed = edits.removed.filter(
    (one) => broughtBack({ removed: [one] }, installed, next).length === 0,
  );
  return added.length + changed.length + removed.length === 0
    ? {}
    : {
        checks: {
          added: added.slice(-CARRIED),
          removed: removed.slice(-CARRIED),
          changed: changed.slice(-CARRIED),
        },
      };
}
