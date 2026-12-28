import { candidateBody, splitSetup } from "../../core/provision/api.ts";
import {
  type CheckEdits,
  type ChecksRead,
  checkEdits,
  type RepoCheck,
  recordedChecks,
  sameCheck,
  sameChecks,
  sameOrder,
} from "./checks.ts";
import { proposedSetup } from "./installed.ts";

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
  /** The body as Orca proposed it last, and as it is. */
  setup?: "unknown" | { proposed: string; installed: string };
  checks?: "unknown" | CheckEdits;
}

/** Reads what the user changed in the installed script `current` and the checks `installed`. */
export function readHandEdits(
  root: string,
  current: string | null,
  installed: ChecksRead,
): HandEdits {
  const edits: HandEdits = {};
  if (current !== null) {
    const proposed = proposedSetup(root, current);
    edits.setup =
      proposed === undefined
        ? "unknown"
        : {
            proposed: splitSetup(proposed).body,
            installed: splitSetup(current).body,
          };
  }
  if (installed.state !== "absent") {
    const proposed =
      installed.state === "valid"
        ? recordedChecks(root, installed.file)?.proposed
        : undefined;
    edits.checks =
      proposed === undefined || installed.state !== "valid"
        ? "unknown"
        : checkEdits(proposed, installed.file.checks);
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
              : setup.proposed === setup.installed
                ? "none"
                : { diff: lineDiff(setup.proposed, setup.installed) },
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
 * The lines of the user's edit from `proposed` to `installed` that `next`
 * undoes, each once, in their order. They are told by how often each is
 * there, so that a line which only comes to lie elsewhere for what else is
 * new around it is not called gone. Blank lines are nobody's edit.
 */
function undoneLines(
  proposed: string,
  installed: string,
  next: string,
): Pick<Undone, "lost" | "back" | "moved"> {
  const count = (text: string) => {
    const lines = new Map<string, number>();
    for (const line of text.split("\n"))
      lines.set(line, (lines.get(line) ?? 0) + 1);
    return (line: string) => lines.get(line) ?? 0;
  };
  const [was, is, will] = [proposed, installed, next].map(count);
  const edit = diffLines(proposed, installed);
  const of = (op: DiffLine["op"]) => [
    ...new Set(
      edit
        .filter((one) => one.op === op && one.line.trim() !== "")
        .map(({ line }) => line),
    ),
  ];
  const [added, removed] = [of("+"), of("-")];
  // One that the user moved is both. It is moved back when it is on the other
  // side again of a line that they put it past: told of lines that are there
  // once, since of others nobody can say which is which.
  const single = (line: string) =>
    was(line) === 1 && is(line) === 1 && will(line) === 1;
  const [before, now, then] = [proposed, installed, next].map((text) => {
    const lines = text.split("\n");
    return (a: string, b: string) => lines.indexOf(a) < lines.indexOf(b);
  });
  const others = [...new Set(installed.split("\n"))].filter(single);
  return {
    lost: added.filter((line) => will(line) < is(line)),
    back: removed.filter((line) => will(line) > is(line)),
    moved: added.filter(
      (line) =>
        removed.includes(line) &&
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

/** The checks of the user's `edits` to `installed` that `next` undoes. */
function undoneChecks(
  edits: CheckEdits,
  installed: readonly RepoCheck[],
  next: readonly RepoCheck[],
): UndoneCheck[] {
  const there = new Set(installed.map(({ id }) => id));
  const lines = new Set(installed.map(({ run }) => run));
  // Under another name it is the same check by the line it runs, be that the
  // name of a check that is there.
  const fresh = next.filter(({ id }) => !there.has(id));
  const back = next.filter(({ id, run }) =>
    edits.removed.some(
      (one) =>
        (one.id === id && !there.has(id)) ||
        (one.run === run && !lines.has(run)),
    ),
  );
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
    const body = candidateBody(candidate);
    if (edits.setup === "unknown") {
      if (splitSetup(current).body !== body) undone.unknown.push("setup");
    } else if (edits.setup)
      Object.assign(
        undone,
        undoneLines(edits.setup.proposed, edits.setup.installed, body),
      );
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
