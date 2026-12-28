import * as path from "node:path";
import { atWords, plainText } from "../../core/layout/api.ts";
import { type NoticeLevel, withoutCredentials } from "../../core/notice/api.ts";
import {
  type SetupStatus,
  TIMEOUT_RC,
  type Verification,
} from "../../core/provision/api.ts";
import {
  type ChecksStatus,
  checkLine,
  countChecks,
  type RepoCheck,
} from "./checks.ts";
import type { Undone } from "./doctor-edits.ts";
import { fixOf } from "./doctor-fix.ts";
import type { HealthItem, HealthListing } from "./health-view.ts";

/**
 * What the doctor says to the user, and health with it: the words alone,
 * from facts that somebody else read. Each message is a finding and what to
 * do about it first, in plain words, with the rest for whoever opens it
 * (`closed` beside the whole `text`). Nothing here names a state of the code,
 * and nothing is said twice.
 */

/** A message as a notice takes it: `closed` is what its row says until it is opened. */
export interface Said {
  level: NoticeLevel;
  text: string;
  closed?: string;
}

/** Most entries of a list that is said whole: a longer one is a count and an example. */
const LISTED = 3;

const many = (count: number, one: string, more = `${one}s`): string =>
  `${count} ${count === 1 ? one : more}`;

/** `a`, `a and b`, `a, b and c`. */
export function listed(items: readonly string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** One line of what a model or a file wrote, without what a terminal would obey. */
const flat = (value: string): string =>
  plainText(value).replace(/\s+/g, " ").trim();

/** `text` without the full stop a sentence ends with, for inside a line. */
const unstopped = (text: string): string => text.replace(/[.\s]+$/, "");

/** `text` as a sentence of its own. */
const sentence = (text: string): string =>
  /[.!?…]$/.test(text) ? text : `${text}.`;

/** Those of `files` that say the most in a line: the ones nearest the root first. */
function examples(files: readonly string[], first: readonly string[]) {
  const depth = (file: string) => file.split("/").length;
  const order = (list: readonly string[]) =>
    [...list].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  return [...new Set([...order(first), ...order(files)])]
    .slice(0, 2)
    .map((file) => path.basename(file));
}

/**
 * That `files` changed since what was made from them: all of them by name up
 * to `LISTED`, and a count with two of them beyond. `made` is `it was` or
 * `they were`; `both` are the files to name first.
 */
function changedLine(
  files: readonly string[],
  made: string,
  both: readonly string[] = [],
): string {
  if (files.length === 0) return `Files ${made} made from have changed.`;
  const count = `${many(files.length, "file")} ${made} made from ${files.length === 1 ? "has" : "have"} changed`;
  if (files.length <= LISTED)
    return `${count}: ${listed(files.map((file) => path.basename(file)))}.`;
  return `${count}, including ${listed(examples(files, both))}.`;
}

/** Why the checks file does not read, in words. */
function unreadable(reason: string): string {
  if (reason === "not JSON") return "it is not valid JSON";
  if (reason === "schema mismatch")
    return "it does not have the shape Orca writes";
  return flat(reason);
}

/** Whether the checks have none that runs after each phase, without which no build starts. */
const noPhase = (checks: ChecksStatus): boolean =>
  (checks.state === "current" || checks.state === "drifted") &&
  !checks.file.checks.some((check) => check.gate === "phase");

/** What of the checks keeps a build from starting. */
function blocks(checks: ChecksStatus): string | undefined {
  if (checks.state === "absent") return "this repository has no checks yet";
  if (checks.state === "invalid")
    return `the checks file cannot be read (${unreadable(checks.reason)})`;
  return noPhase(checks) ? "no check runs after each phase" : undefined;
}

/** What is wrong with the setup script and the checks, as one thing to do. */
export interface SetupFinding {
  /** No build starts until it is fixed. */
  blocking: boolean;
  /** The finding, in a line. */
  headline: string;
  /** What follows from it, and the command that fixes it. */
  lines: string[];
}

const SETUP_COMMAND = "/health setup";

/**
 * The one finding about `.orca/setup` and `.orca/checks.json`, which the same
 * pass makes again: undefined when both are up to date, or what is left was
 * dismissed (`hidden`, by the id of the live issue). What blocks a build is
 * said whether it was dismissed or not. `told` names what the reader has
 * been told already and this finding is not about: it is left out, and
 * never called dismissed.
 */
export function setupFinding(
  setup: SetupStatus,
  checks: ChecksStatus,
  hidden: ReadonlySet<string> = new Set(),
  told: ReadonlySet<string> = new Set(),
): SetupFinding | undefined {
  const block = blocks(checks);
  const setupOpen =
    setup.state !== "current" && !hidden.has("setup") && !told.has("setup");
  const stale =
    block === undefined &&
    checks.state === "drifted" &&
    !hidden.has("checks") &&
    !told.has("checks");
  if (block !== undefined && !told.has("checks")) {
    const also =
      setup.state === "absent"
        ? "There is no setup script either: new worktrees get only the files git tracks."
        : setup.state === "unstamped"
          ? "The setup script was edited by hand, so Orca cannot tell when it goes out of date."
          : setup.state === "drifted"
            ? `The setup script may be out of date too: ${changedLine(setup.changed, "it was")}`
            : undefined;
    // One that is there is not made again as long as it works.
    const there = setupOpen && setup.state !== "absent";
    const what = `the checks${setupOpen && !there ? " and the setup script" : ""}`;
    return {
      blocking: true,
      headline: hidden.has("checks")
        ? `Builds are still blocked: ${block}. You dismissed this warning.`
        : `Builds cannot start: ${block}`,
      lines: [
        ...(setupOpen && also ? [also] : []),
        `${SETUP_COMMAND} ${checks.state === "absent" ? "works out" : "makes"} ${what}${checks.state === "absent" ? "" : " again"}, tests them, and asks before installing.${there ? " It tests the setup script first, and keeps it if it still works." : ""}`,
      ],
    };
  }
  if (!setupOpen && !stale) return undefined;
  // Said only while it is true: checks that block were told of elsewhere.
  const works = block === undefined ? " · builds still work" : "";
  if (
    setupOpen &&
    setup.state === "drifted" &&
    stale &&
    checks.state === "drifted"
  ) {
    const both = setup.changed.filter((file) => checks.changed.includes(file));
    return {
      blocking: false,
      headline: `Setup script and checks may be out of date${works}`,
      lines: [
        changedLine(
          [...new Set([...setup.changed, ...checks.changed])],
          "they were",
          both,
        ),
        `${SETUP_COMMAND} keeps the script if it still works, remakes the checks, and asks first.`,
      ],
    };
  }
  const checksToo =
    stale && checks.state === "drifted"
      ? [
          `The checks may be out of date: ${changedLine(checks.changed, "they were")}`,
        ]
      : [];
  const and = checksToo.length ? ", and the checks may be out of date" : "";
  if (setupOpen && setup.state === "absent")
    return {
      blocking: false,
      headline: `No setup script yet${and}${works}`,
      lines: [
        "New worktrees get only the files git tracks: no dependencies, nothing generated.",
        ...checksToo,
        `${SETUP_COMMAND} writes one${checksToo.length ? " and remakes the checks" : ""}, tests ${checksToo.length ? "them" : "it"}, and asks before installing.`,
      ],
    };
  if (setupOpen && setup.state === "unstamped")
    return {
      blocking: false,
      headline: `Setup script was edited by hand${and}${works}`,
      lines: [
        "Orca cannot tell when a script it did not install goes out of date.",
        ...checksToo,
        `${SETUP_COMMAND} tests yours, and keeps it if it works. If not, it makes a new one, shows how that differs from yours, and asks before installing.`,
      ],
    };
  if (setupOpen && setup.state === "drifted")
    return {
      blocking: false,
      headline: `Setup script may be out of date${works}`,
      lines: [
        changedLine(setup.changed, "it was"),
        `${SETUP_COMMAND} tests it, and keeps it if it still works. If not, it makes a new one and asks before installing.`,
      ],
    };
  return {
    blocking: false,
    headline: `Checks may be out of date${works}`,
    lines: [
      ...(checks.state === "drifted"
        ? [changedLine(checks.changed, "they were")]
        : []),
      `${SETUP_COMMAND} remakes them${setup.state === "current" ? " and the setup script" : ""}, tests them, and asks before installing.`,
    ],
  };
}

/** The day the header of an installed script says it was tested on. */
export function testedOn(verified: string | undefined): string | undefined {
  const [date = ""] = (verified ?? "").split(" ");
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

/**
 * When the installed script was tested and how long that took, from its
 * header's record: of the text that was tested, which the installed one may
 * not be any more.
 */
function tested(
  setup: Extract<SetupStatus, { state: "current" | "drifted" }>,
): string {
  const { verified } = setup.header;
  const date = testedOn(verified);
  if (date === undefined)
    return setup.edited ? " · edited by hand since Orca installed it" : "";
  if (setup.edited) return ` · edited by hand since it was tested on ${date}`;
  const seconds = /\bseconds=(\d+)/.exec(verified ?? "")?.[1];
  return ` · tested ${date}${seconds === undefined ? "" : `, which took ${seconds} s`}${setup.edited === undefined ? ", maybe edited since" : ""}`;
}

/** The installed files, the changed ones by file, and the secrets: what a report holds when it is opened. */
function installedLines(
  setup: SetupStatus,
  checks: ChecksStatus,
  secrets: number | undefined,
): string[] {
  const setupChanged = setup.state === "drifted" ? setup.changed : [];
  const checksChanged = checks.state === "drifted" ? checks.changed : [];
  const both = setupChanged.filter((file) => checksChanged.includes(file));
  const group = (title: string, files: readonly string[]) =>
    files.length ? [title, ...files.map((file) => `  ${file}`)] : [];
  const changed = [
    ...group("Changed, and used for both:", both),
    ...group(
      "Changed, and used for the setup script:",
      setupChanged.filter((file) => !both.includes(file)),
    ),
    ...group(
      "Changed, and used for the checks:",
      checksChanged.filter((file) => !both.includes(file)),
    ),
  ];
  const script =
    setup.state === "absent"
      ? "Setup script: none (.orca/setup)"
      : `Setup script: .orca/setup · ${many(setup.lines, "line")}${setup.state === "unstamped" ? " · edited by hand" : tested(setup)}`;
  const list =
    checks.state === "absent"
      ? "Checks: none (.orca/checks.json)"
      : checks.state === "invalid"
        ? `Checks: .orca/checks.json cannot be read (${unreadable(checks.reason)})`
        : `Checks: .orca/checks.json · ${countChecks(checks.file.checks)} · made ${checks.file.provenance.derivedAt.slice(0, 10)}${checks.edited ? ", edited by hand since" : checks.edited === undefined ? ", maybe edited since" : ""}`;
  const folder = `Secrets folder: ${secrets === undefined ? "none" : secrets === 0 ? "empty" : many(secrets, "file")} (.orca/secrets)`;
  return [...changed, ...(changed.length ? [""] : []), script, list, folder];
}

/** How the Orca an entry was seen on relates to the one that runs. */
export type SeenOn =
  | "running"
  /** Another one: `older` when the one that runs has it in its history. */
  | { commit: string; older: boolean };

const BY_ROUTE = {
  setup: "remakes the setup script and the checks with it in mind",
  objective: "starts an objective that fixes it, and marks the report done",
  suggestion: "shows it",
  manual: "shows it",
} as const;

/** What `/health status <id>` does for `item`, as the line under it says. */
function shows(item: HealthItem): string {
  const fix = fixOf(item);
  return `/health fix ${item.id} ${fix ? BY_ROUTE[fix.route] : "shows it"}.`;
}

/** The saved reports of one kind: how many, the title of each or of the newest, and the command. */
function reports(
  items: readonly HealthItem[],
  about: string,
  seenOn: (item: HealthItem) => SeenOn,
): string[] {
  if (items.length === 0) return [];
  const other = (item: HealthItem): string => {
    // Only what is about Orca may be fixed by another Orca.
    if (item.about !== "orca") return "";
    const on = seenOn(item);
    return on === "running"
      ? ""
      : `from ${on.older ? "an older" : "another"} version (${on.commit}); may be fixed`;
  };
  const title = (item: HealthItem) =>
    `${unstopped(flat(item.title))}${item.state === "seen-again" ? " (seen again since you marked it done)" : ""}`;
  const count = `${many(items.length, "saved report")} about ${about}`;
  const [first] = items;
  if (items.length === 1 && first) {
    const note = other(first);
    return [
      `${count}${note ? `, ${note}` : ""}:`,
      sentence(title(first)),
      shows(first),
    ];
  }
  if (items.length <= LISTED)
    return [
      `${count}:`,
      // Each with what its command does: for some that is more than showing it.
      ...items.flatMap((item) => {
        const note = other(item);
        return [
          `${sentence(title(item))}${note ? ` (${note})` : ""}`,
          `  ${shows(item)}`,
        ];
      }),
    ];
  if (!first) return [];
  const note = other(first);
  return [
    `${count}. The newest${note ? `, ${note}` : ""}:`,
    sentence(title(first)),
    `${shows(first)} Press h for the whole list (Esc first, if you are typing).`,
  ];
}

/** What is said of the records that did not read, a line per directory and kind. */
export function unreadLines(listing: HealthListing): string[] {
  return listing.unread.flatMap(({ dir, version, broken }) => [
    ...(version
      ? [
          `${many(version, "saved report")} in ${dir} ${version === 1 ? "was" : "were"} written by another version of Orca. This one leaves ${version === 1 ? "it" : "them"} alone and shows ${version === 1 ? "it" : "them"} nowhere.`,
        ]
      : []),
    ...(broken
      ? [
          `${many(broken, "saved report")} in ${dir} cannot be read: ${broken === 1 ? "the file is" : "the files are"} damaged.`,
        ]
      : []),
  ]);
}

/** What `/health status` reports from. */
export interface ReportFacts {
  listing: HealthListing;
  /** The repository's own facts; undefined outside one. */
  repository?: {
    setup: SetupStatus;
    checks: ChecksStatus;
    secrets: number | undefined;
  };
  /** Why the setup script and the checks could not be read, inside a repository. */
  unread?: string;
  /** Why the saved reports could not be read whole. */
  failed?: string;
  /** Which Orca runs: what it is, and where it lies. */
  orca: { version: string; root: string };
  seenOn(item: HealthItem): SeenOn;
  /**
   * A proposal or a question of the doctor waits for a reply: in this chat,
   * where it is asked, or in the chat outside the objective, which alone
   * can answer it.
   */
  waits?: "here" | "outside";
}

/** The live items of `listing` that the user dismissed, by id. */
export function hiddenIssues(listing: HealthListing): Set<string> {
  return new Set(
    listing.items
      .filter((item) => item.kind === "live" && item.state === "dismissed")
      .map((item) => item.id),
  );
}

/**
 * `/health status`: what is wrong and what to do, what blocks a build first.
 * Closed it is that alone; opened it adds the changed files, the installed
 * files, the secrets folder and which Orca runs. It says that all is well
 * only when nothing blocks a build and everything could be read.
 */
export function doctorReport(facts: ReportFacts): Said {
  const { listing, repository } = facts;
  const hidden = hiddenIssues(listing);
  const finding = repository
    ? setupFinding(repository.setup, repository.checks, hidden)
    : undefined;
  const open = listing.items.filter((item) => item.open);
  // What keeps something from starting is said whether it was dismissed or not.
  const locks = listing.items.filter(
    (item) => item.live !== undefined && item.live.fix !== "setup",
  );
  const entries = open.filter((item) => item.kind === "entry");
  const pending = listing.items.filter(
    (item) => item.state === "validating",
  ).length;
  const unread = unreadLines(listing);
  /** Each is a finding with what to do about it; the first one's first line is the headline. */
  const paragraphs: string[][] = [];
  if (finding?.blocking) paragraphs.push([finding.headline, ...finding.lines]);
  if (facts.unread !== undefined)
    paragraphs.push([
      "Could not read the setup script and the checks, so nobody knows whether a build can start",
      sentence(flat(facts.unread)),
      `${SETUP_COMMAND} goes through both again, tests them, and asks before installing.`,
    ]);
  if (finding && !finding.blocking)
    paragraphs.push([finding.headline, ...finding.lines]);
  for (const item of locks)
    paragraphs.push([
      `${unstopped(flat(item.title))}${item.open ? "" : ". You dismissed this warning"}`,
      ...(item.live?.advice ? [sentence(flat(item.live.advice))] : []),
    ]);
  const mine = reports(
    entries.filter((item) => item.about !== "orca"),
    "your project",
    facts.seenOn,
  );
  if (mine.length) paragraphs.push(mine);
  const orcas = reports(
    entries.filter((item) => item.about === "orca"),
    "Orca itself",
    facts.seenOn,
  );
  if (orcas.length) paragraphs.push(orcas);
  if (facts.failed !== undefined)
    paragraphs.push([
      "The saved reports could not all be read",
      sentence(flat(facts.failed)),
    ]);
  if (unread.length) paragraphs.push(unread);
  const well = paragraphs.length === 0;
  const notes = [
    ...(pending
      ? [
          `${many(pending, "possible problem")} ${pending === 1 ? "is" : "are"} being checked in the background.`,
        ]
      : []),
    ...(facts.waits
      ? [
          facts.waits === "here"
            ? "A question about the setup waits in this chat for your reply."
            : "A question about the setup waits for your reply in the chat outside this objective.",
        ]
      : []),
  ];
  // What a dismissal hides is still so: it is no "up to date".
  const dismissedFinding =
    repository && !finding
      ? setupFinding(repository.setup, repository.checks)
      : undefined;
  if (well)
    paragraphs.push(
      dismissedFinding
        ? [
            "No open problems, apart from a warning you dismissed:",
            sentence(
              dismissedFinding.headline.replace(/ · builds still work$/, ""),
            ),
            `/health reopen ${[...hidden].find((id) => id === "setup" || id === "checks")} shows it again.`,
          ]
        : [
            repository
              ? "Setup and checks are up to date. No open problems."
              : "No open problems.",
          ],
    );
  if (notes.length) paragraphs.push(notes);
  const closed = paragraphs.map((lines) => lines.join("\n")).join("\n\n");
  const dismissed = [...hidden].filter(
    (id) => !(id === "checks" && finding?.blocking),
  );
  const more = [
    ...(repository
      ? installedLines(repository.setup, repository.checks, repository.secrets)
      : []),
    ...(dismissed.length
      ? [
          `Dismissed by you: ${listed(dismissed)}. /health reopen and the name shows one again.`,
        ]
      : []),
    `Orca ${facts.orca.version}`,
    facts.orca.root,
  ];
  return {
    level: well ? "success" : "warning",
    closed,
    text: `${closed}\n\n${more.join("\n")}`,
  };
}

/** What `/orca init` says when both files are as they should be. */
export const NOTHING_TO_SET_UP = `Nothing to set up: the setup script and the checks are up to date. ${SETUP_COMMAND} makes them again anyway.`;

/** The last lines of what a command printed, as rows of their own. */
function lastLines(tail: string, count: number): string[] {
  return tail
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .map((line) => `  ${line}`);
}

/** How a proof of a setup script went, in a sentence. */
export function verificationSays(
  verification: Verification,
  check: string | null,
): string {
  const { rc, checkRc, seconds, clean, dirty } = verification;
  const command = check && flat(withoutCredentials(check));
  if (rc === TIMEOUT_RC)
    return `The script did not finish and was stopped after ${seconds} s.`;
  if (rc !== 0)
    return `The script failed with exit code ${rc} after ${seconds} s, so the command that tests it never ran.`;
  if (checkRc !== undefined && checkRc !== 0)
    return `The script ran (${seconds} s), but the command that tests it failed with exit code ${checkRc}${command ? `: ${command}` : "."}`;
  if (!clean)
    return `The script ran (${seconds} s), but left changed files behind: ${dirty.length ? atWords(dirty.join(", "), 200) : "files git tracks"}.`;
  return `The script ran in ${seconds} s${command ? `, and the command that tests it passed: ${command}` : "; no command was found to test it with"}.`;
}

/** What the doctor says when its new script still fails after every repair. */
export function failedPass(
  verification: Verification | undefined,
  check: string | null,
  rounds: number,
  report: string,
): Said {
  const headline = `Nothing installed: the new setup script still fails after ${many(rounds, "attempt")} to repair it`;
  const why = verification
    ? verificationSays(verification, check)
    : "It could not be tested at all.";
  const again = `${SETUP_COMMAND} tries again. The full report is in ${report}`;
  const output = verification ? lastLines(verification.tail, 12) : [];
  return {
    level: "warning",
    closed: [headline, why, again].join("\n"),
    text: [
      headline,
      why,
      ...(output.length ? ["Its last output:", ...output] : []),
      again,
    ].join("\n"),
  };
}

/** `text` as code within a line of Markdown, whatever it holds, but for a password in a URL. */
function code(text: string): string {
  const line = withoutCredentials(text)
    .replace(/\s*\n\s*/g, " ⏎ ")
    .trim();
  const longest = Math.max(
    0,
    ...(line.match(/`+/g) ?? []).map((ticks) => ticks.length),
  );
  const ticks = "`".repeat(longest + 1);
  return longest ? `${ticks} ${line} ${ticks}` : `\`${line}\``;
}

/**
 * What a proposal would undo of what was edited by hand, as Markdown for the
 * very top of it: each edit by name, since this is read before an approval,
 * and the files of which nobody can tell. Nothing when there is neither.
 */
export function undoneSays(undone: Undone): string[] {
  const lines = [
    ...undone.lost.map(
      (line) => `The setup script loses a line that was added: ${code(line)}`,
    ),
    ...undone.back.map(
      (line) =>
        `The setup script gets back a line that was removed: ${code(line)}`,
    ),
    ...undone.moved.map(
      (line) =>
        `The setup script has a line that was moved back where it was: ${code(line)}`,
    ),
    ...undone.checks.map((one) => {
      const line = code(checkLine(one.check));
      if (one.how === "back")
        return `A check that was removed comes back: ${line}`;
      if (one.how === "lost")
        return `A check that was added or changed is not among those proposed: ${line}`;
      return `A check that was added or changed becomes another: ${line} is now ${code(checkLine(one.to))}`;
    }),
    ...(undone.reordered
      ? ["The checks run in another order than the one they were put in."]
      : []),
  ];
  const files = undone.unknown.map((one) =>
    one === "setup" ? "setup script" : "checks",
  );
  return [
    ...(lines.length
      ? [
          `**This would undo what was changed by hand:**\n\n${lines.map((line) => `- ${line}`).join("\n")}`,
        ]
      : []),
    ...(files.length
      ? [
          `**Orca cannot tell what was edited by hand in the installed ${listed(files)}:** the changes below are where to look.`,
        ]
      : []),
  ];
}

/** What Orca found of an installed setup script that it tested again. */
export interface KeptFacts {
  /** How long the script ran. */
  seconds: number;
  /** The command that tested it; null where the checks that run after each phase did. */
  check: string | null;
  /** The checks fit the commit it was tested at too, so there is nothing else to work out. */
  over: boolean;
}

/** What the doctor says once it wrote that an installed script still works. */
export function keptSays(facts: KeptFacts): Said {
  const by =
    facts.check === null
      ? "the checks that run after each phase passed"
      : `the command that tests it passed: ${flat(withoutCredentials(facts.check))}`;
  const headline = `The setup script still works${facts.over ? "" : ", so it stays as it is"}`;
  const lines = [
    facts.over
      ? "It stays as it is. The checks match the same commit of the main branch, so there is nothing to install."
      : "Orca goes on with the checks.",
  ];
  return {
    level: facts.over ? "success" : "info",
    closed: [headline, ...lines].join("\n"),
    text: [
      headline,
      ...lines,
      `In a fresh worktree of the main branch it ran in ${facts.seconds} s, and ${sentence(by)}`,
      "Only the date and the files it was tested with were written into it.",
    ].join("\n"),
  };
}

/** What the setup agent left open, where nothing else tells it: a model wrote it, so all of it under a line of ours. */
const leftOpen = (open: string | undefined): string[] =>
  open === undefined
    ? []
    : [
        "The setup agent left this open:",
        ...open.split("\n").map((line) => `  ${plainText(line)}`),
      ];

/** What the doctor says when a script that had just passed its test then failed under the checks. */
export function failedAgain(
  verification: Verification,
  open: string | undefined,
  report: string,
): Said {
  const headline =
    "No checks proposed: the setup script passed its test, and then failed when they were tried";
  const why = verificationSays(verification, null);
  const again = `${SETUP_COMMAND} tries again. The full report is in ${report}`;
  const output = lastLines(verification.tail, 12);
  return {
    level: "warning",
    closed: [headline, why, ...leftOpen(open), again].join("\n"),
    text: [
      headline,
      why,
      ...(output.length ? ["Its last output:", ...output] : []),
      ...leftOpen(open),
      again,
    ].join("\n"),
  };
}

/** What a pass came to that kept the script and has no checks to propose. */
export interface NothingProposed {
  /** The checks came out as they are installed, passed, and stay. Otherwise none could be shown to pass. */
  kept: boolean;
  /** Whether the installed ones have one that runs after each phase, without which no build starts. */
  builds: boolean;
  /** The checks that could not be shown to pass, by their names. */
  leftOut: readonly string[];
  /** What the setup agent left open. */
  open: string | undefined;
  report: string;
}

/** What the doctor says at the end of such a pass, with what the user has to know of it. */
export function nothingProposed(facts: NothingProposed): Said {
  const { kept, builds } = facts;
  const left = [...new Set(facts.leftOut)];
  const headline = kept
    ? builds
      ? "The checks passed on the commit of the main branch that was tested, so they stay as they are"
      : "The checks still pass, but none runs after each phase, so no build can start"
    : "No check could be shown to pass, so none is proposed";
  const lines = (names: string) => [
    ...(builds
      ? kept
        ? []
        : ["The installed checks stay as they are."]
      : [
          'Add a check with "gate": "phase" to .orca/checks.json, or run /health setup again, before starting a build.',
        ]),
    ...(left.length
      ? [
          `Left out, because ${left.length === 1 ? "it" : "they"} could not be shown to pass: ${names}.`,
        ]
      : []),
    ...leftOpen(facts.open),
  ];
  const few =
    left.length > LISTED
      ? `${left.length} checks, ${left[0]} among them`
      : listed(left);
  return {
    level: kept && builds && facts.open === undefined ? "success" : "warning",
    closed: [headline, ...lines(few)].join("\n"),
    text: [
      headline,
      ...lines(listed(left)),
      `The full report is in ${facts.report}`,
    ].join("\n"),
  };
}

/**
 * That the doctor's agent read files otherwise than they were tested: which
 * (all of them, since this is read before an approval), where, and why.
 */
export function unlikeSays(unlike: {
  checkout: string;
  files: readonly string[];
  uncommitted: boolean;
}): string {
  const { files, checkout } = unlike;
  const one = files.length === 1;
  return unlike.uncommitted
    ? `${listed(files)} ${one ? "has" : "have"} changes in ${checkout} that are not committed; the script and the checks were tested without them.`
    : `${listed(files)} ${one ? "is" : "are"} not in ${checkout} as on the main branch, where the script and the checks were tested.`;
}

/** What was installed, by file. */
export interface InstalledFacts {
  setup: boolean;
  /** The checks that were installed; undefined when the checks were not. */
  checks?: readonly RepoCheck[];
  /** The checks that were left out, with why. */
  leftOut: readonly { id: string; why: string }[];
  /** The checks that run at the end of every build, with why. */
  alwaysRun: readonly { id: string; why: string }[];
  /** What the script expects under `.orca/secrets`, in its author's words. */
  secrets: string;
  secretsDir: string;
  /** Where the files are that the install replaced by others. */
  replaced: readonly string[];
}

/** What the doctor says once it installed something. */
export function installedSays(facts: InstalledFacts): Said {
  const { checks } = facts;
  const what = [
    ...(facts.setup ? ["the setup script"] : []),
    ...(checks ? [countChecks(checks)] : []),
  ];
  const usable =
    checks === undefined || checks.some((check) => check.gate === "phase");
  const secrets = facts.setup ? facts.secrets.trim() : "";
  // A second entry under a name that is installed was never run: it is no
  // check that failed, and the one of that name did pass.
  const names = new Set(checks?.map((check) => check.id));
  const left = [...new Set(facts.leftOut.map(({ id }) => id))];
  const repeated = left.filter((id) => names.has(id));
  const unproven = left.filter((id) => !names.has(id));
  const lines = [
    ...(facts.setup
      ? ["New worktrees are set up with the script from now on."]
      : []),
    ...(usable
      ? []
      : [
          'Add a check with "gate": "phase" to .orca/checks.json, or run /health setup again, before starting a build.',
        ]),
    ...(checks && unproven.length
      ? [
          `Not installed, because ${unproven.length === 1 ? "it" : "they"} could not be shown to pass: ${listed(unproven)}. The report above says why.`,
        ]
      : []),
    ...(checks && repeated.length
      ? [
          `The proposal named ${listed(repeated)} more than once: the first check of that name is the one that was run and installed, and the others were left out.`,
        ]
      : []),
    ...(checks && facts.alwaysRun.length
      ? [
          `${listed(facts.alwaysRun.map(({ id }) => id))} ${facts.alwaysRun.length === 1 ? "runs" : "run"} at the end of every build: the list of files ${facts.alwaysRun.length === 1 ? "it reads" : "they read"} could not be used.`,
        ]
      : []),
  ];
  const headline = usable
    ? `Installed ${listed(what)}`
    : `Installed ${listed(what)}. Builds still need a check that runs after each phase`;
  const kept = facts.replaced.length
    ? [
        "What was there before is kept in:",
        ...facts.replaced.map((file) => `  ${file}`),
      ]
    : [];
  const level = usable ? "success" : "warning";
  if (!secrets && !kept.length)
    return { level, text: [headline, ...lines].join("\n") };
  return {
    level,
    closed: [
      headline,
      ...lines,
      ...(secrets
        ? [
            "The script expects secrets that you add yourself, under .orca/secrets.",
          ]
        : []),
    ].join("\n"),
    text: [
      headline,
      ...lines,
      ...(secrets
        ? [
            `The script expects secrets that you add yourself, under ${facts.secretsDir}:`,
            ...secrets.split("\n").map((line) => `  ${line}`),
          ]
        : []),
      ...kept,
    ].join("\n"),
  };
}

/** The four lines of what the doctor does about an item, and what the user may do. */
export function describeItem(item: HealthItem): Said {
  const entry = item.entry;
  const live = item.live;
  const title = unstopped(flat(item.title));
  // The id once: the other mark is the same line with another word.
  const marks =
    item.kind === "live"
      ? `Orca takes it off the list once it is fixed. To hide it until something changes: /health dismiss ${item.id}`
      : `${
          item.about === "orca"
            ? "Nothing in this repository changes Orca. Once your Orca has the fix"
            : "Once you fixed it"
        }: /health done ${item.id} (with dismiss in place of done it is hidden instead)`;
  const evidence = (live?.evidence ?? entry?.evidence ?? []).map(
    (one) => `  ${flat(one)}`,
  );
  const whole = [
    ...(live ? [sentence(flat(live.cause))] : []),
    ...(entry ? [`What goes wrong: ${sentence(flat(entry.cause))}`] : []),
    ...(entry?.improvement
      ? [`Suggested change: ${sentence(flat(entry.improvement))}`]
      : []),
    ...(live?.advice ? [sentence(flat(live.advice))] : []),
  ];
  return {
    level: "info",
    closed: [title, marks].join("\n"),
    text: [
      title,
      ...whole,
      ...(evidence.length ? ["What shows it:", ...evidence] : []),
      marks,
    ].join("\n"),
  };
}

/** Where an item stands, in a word or two, for a model that looks. */
const stands = (item: HealthItem): string =>
  item.kind === "signal"
    ? item.state === "validating"
      ? "a report that is still being checked"
      : "a report that was not confirmed"
    : item.state === "done"
      ? "marked done"
      : item.state === "dismissed"
        ? "dismissed"
        : item.state === "blocking"
          ? "open, and keeps builds from starting"
          : item.state === "seen-again"
            ? "open: seen again after it was marked done"
            : "open";

/**
 * Every item of the list in a line each, with its id: what a model that
 * looks goes on from, since the report names only some.
 */
export function lookList(listing: HealthListing): string | undefined {
  if (!listing.items.length) return undefined;
  return [
    "Every item, by its id:",
    ...listing.items.map(
      (item) => `  ${item.id} · ${stands(item)} · ${flat(item.title)}`,
    ),
  ].join("\n");
}

/**
 * One item whole, for a model that looks: where it stands and what can be
 * done about it now, then all that is recorded of it. It offers no fix or
 * mark that would only be refused.
 */
export function lookItem(item: HealthItem): Said {
  // All of it, as it is kept: a model wrote most of it, so it is called data.
  const record = [
    "What is recorded of it, as data:",
    JSON.stringify({
      ...(item.live ? { live: item.live } : {}),
      ...(item.entry ? { entry: item.entry } : {}),
      ...(item.signal ? { signal: item.signal } : {}),
      ...(item.decided ? { decided: item.decided } : {}),
    }),
  ];
  // Whose it is, in the words the list has; of a signal nobody said.
  const head = [
    item.id,
    stands(item),
    ...(item.whose ? [`about ${item.whose}`] : []),
  ].join(" · ");
  if (item.kind === "signal") {
    const signal = item.signal;
    return {
      level: "info",
      text: [
        head,
        unstopped(flat(item.title)),
        ...(signal ? [`What was noticed: ${sentence(flat(signal.what))}`] : []),
        "There is nothing to fix or to mark: nobody has confirmed it.",
        ...record,
      ].join("\n"),
    };
  }
  const settled = item.state === "done" || item.state === "dismissed";
  const whole = describeItem(item).text.split("\n");
  const fix = fixOf(item);
  return {
    level: "info",
    text: [
      head,
      // Its last line offers the marks of an open item.
      ...(settled ? whole.slice(0, -1) : whole),
      ...(settled
        ? [`To open it again: /health reopen ${item.id}`]
        : fix
          ? [`Its fix: ${shows(item)}`]
          : []),
      ...(item.seen !== undefined && item.seen > 1
        ? [
            `Seen ${item.seen} times${item.last ? `, last on ${item.last.slice(0, 10)}` : ""}.`,
          ]
        : []),
      ...record,
    ].join("\n"),
  };
}
