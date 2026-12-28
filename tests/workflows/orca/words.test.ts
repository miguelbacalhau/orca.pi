import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { atWords } from "../../../src/core/layout/api.ts";
import {
  type NoticeData,
  type RowSource,
  renderNotice,
  shownNotice,
} from "../../../src/core/notice/api.ts";
import {
  provisionSays,
  type SetupStatus,
  secretSays,
} from "../../../src/core/provision/api.ts";
import { postDraft } from "../../../src/session/github/draft.ts";
import { GIT } from "../../../src/session/worktrees/api.ts";
import type { ChecksStatus } from "../../../src/workflows/orca/checks.ts";
import {
  describeItem,
  doctorReport,
  failedAgain,
  failedPass,
  installedSays,
  keptSays,
  nothingProposed,
  type ReportFacts,
  type Said,
} from "../../../src/workflows/orca/doctor-words.ts";
import { healthNotifications } from "../../../src/workflows/orca/health.ts";
import { liveIssues } from "../../../src/workflows/orca/health-live.ts";
import { HEALTH, lostPill } from "../../../src/workflows/orca/health-runner.ts";
import type { Entry } from "../../../src/workflows/orca/health-store.ts";
import {
  type HealthItem,
  type HealthListing,
  listHealth,
} from "../../../src/workflows/orca/health-view.ts";
import { OBJECTIVE } from "../../../src/workflows/orca/notice.ts";
import {
  spikeLeft,
  spikesOwed,
} from "../../../src/workflows/orca/objective-spike.ts";
import { sayRefusals } from "../../../src/workflows/orca/plan-validation.ts";

/**
 * The words a person reads, drawn as the chat draws them from one realistic
 * state: long paths, nine changed files, a cause of eighty words, an id that
 * is a hash. Whatever a notice says must hold at 60 and at 100 columns,
 * closed and opened (AGENTS.md, Words on screen).
 */

const plain = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

const ROOT =
  "/Users/somebody/development/a-rather-long-company-name/services/checkout-and-payments.git";
const ID = "H-20261225195728-19811361";
const CAUSE = Array.from(
  { length: 80 },
  (_, i) =>
    ["the", "fix", "phase", "prompt", "loses", "its", "ending", "when"][i % 8],
).join(" ");

const both = ["Makefile", ".github/workflows/ci.yml"];
const setup = (changed: string[]): SetupStatus => ({
  state: "drifted",
  fingerprint: "9f8e7d6c5b4a39281706f5e4d3c2b1a0",
  current: "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  changed,
  header: { verified: "2026-12-20 rc=0 check_rc=0 seconds=42" },
  lines: 37,
  edited: false,
});
const checks = (changed: string[]): ChecksStatus => ({
  state: "drifted",
  current: "d1",
  changed,
  edited: false,
  file: {
    provenance: { derivedAt: "2026-12-20T10:00:00.000Z", sources: {} },
    checks: [
      { id: "test", run: "make test", timeout: 600, gate: "phase" },
      { id: "e2e", run: "make e2e", timeout: 1800, gate: "final" },
    ],
  },
});

const entry = (about: Entry["about"], over: Partial<Entry> = {}): Entry => ({
  version: 3,
  id: ID,
  at: "2026-12-25T19:57:28.000Z",
  updated: "2026-12-25T19:57:28.000Z",
  about,
  title: "Fix phases lost the end of long problem descriptions",
  cause: CAUSE,
  improvement:
    "Cut the description between two words and put the rest in the brief the fix phase reads.",
  size: "small",
  evidence: [
    "packages/services/checkout/src/workflows/payments/retry/long-module-name.ts: the cut",
  ],
  orca: "0.3.0 215fb4c",
  repository: ROOT,
  seen: [],
  ...over,
});
const item = (about: Entry["about"], over: Partial<Entry> = {}): HealthItem => {
  const of = entry(about, over);
  return {
    id: of.id,
    kind: "entry",
    state: "open",
    open: true,
    title: of.title,
    whose: about === "orca" ? "Orca itself" : "your project",
    about,
    dir: `${ROOT}/.orca/pi/health`,
    entry: of,
    seen: 1,
  };
};
const listing = (items: HealthItem[]): HealthListing => ({
  items,
  open: items.filter((one) => one.open).length,
  blocking: 0,
  unread: [],
});

const facts = (
  items: HealthItem[],
  repository: ReportFacts["repository"],
): ReportFacts => ({
  listing: listing(items),
  repository,
  orca: {
    version: "110263d of 2026-12-25",
    root: "/Users/somebody/.pi/agent/git/github.com/somebody/orca.pi",
  },
  seenOn: () => ({ commit: "215fb4c", older: true }),
});

/** The nine files that changed: six the script was made from, five the checks, two of them both. */
const nine = {
  setup: [
    ...both,
    "package.json",
    "bun.lock",
    "packages/services/checkout/package.json",
    // No extension, as many a script: nothing in its shape says path.
    "tools/bootstrap/install-everything",
  ],
  checks: [
    ...both,
    "biome.json",
    "vitest.config.ts",
    "packages/services/checkout/tsconfig.json",
  ],
};

/** Every file the fixtures name: each is a fact, whatever it looks like. */
const SOURCES = [...new Set([...nine.setup, ...nine.checks])];

const said = (pill: { level: Said["level"]; text: string; closed?: string }) =>
  pill satisfies NoticeData;

const SCRATCH = `${ROOT}/orca..spike-20261225-ab12cd34`;
/** The draft of a pull request, as `/git pr create` puts it in the chat. */
const draft = (): NoticeData => {
  let posted: NoticeData | undefined;
  postDraft(
    {
      appendEntry: (_type: string, data: NoticeData) => {
        posted = data;
      },
      sendMessage: () => {},
    } as never,
    {
      cwd: `${ROOT}/orca-checkout-retries`,
      repo: "a-rather-long-company-name/checkout-and-payments",
      branch: "feature/checkout-retries",
      base: "main",
      head: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
      commits: 9,
      ready: false,
      title: "feat(checkout): retry a declined payment with backoff",
      body: `## Why\n\n${CAUSE}\n\n## What\n\n- Retries back off`,
      delivery: {
        tip: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
        verdict:
          "needs to run again, since the branch changed after it last passed on 9f8e7d6",
      },
    },
  );
  return posted as NoticeData;
};

/** Every main notice of the fixture, by whose it is. */
const notices: [string, RowSource, NoticeData][] = [
  [
    "/health status",
    HEALTH,
    doctorReport(
      facts(
        [
          item("orca"),
          item("project", {
            id: "H-20261224101500-77aa01bc",
            title: "The lint check reads a stale cache",
          }),
        ],
        {
          setup: setup(nine.setup),
          checks: checks(nine.checks),
          secrets: 2,
        },
      ),
    ),
  ],
  [
    "/health status, nothing installed",
    HEALTH,
    doctorReport(
      facts([], {
        setup: { state: "absent" },
        checks: { state: "absent" },
        secrets: undefined,
      }),
    ),
  ],
  [
    "/health status, both edited by hand",
    HEALTH,
    doctorReport(
      facts([], {
        setup: { ...setup(nine.setup), edited: true } as SetupStatus,
        checks: { ...checks(nine.checks), edited: true } as ChecksStatus,
        secrets: 0,
      }),
    ),
  ],
  [
    "/health status, of files nobody knows to be the ones that were tested",
    HEALTH,
    doctorReport(
      facts([], {
        setup: { ...setup(nine.setup), edited: undefined } as SetupStatus,
        checks: { ...checks(nine.checks), edited: undefined } as ChecksStatus,
        secrets: 0,
      }),
    ),
  ],
  ["/health fix <id>", HEALTH, describeItem(item("orca"))],
  [
    "a pass that failed",
    HEALTH,
    failedPass(
      {
        rc: 1,
        seconds: 12,
        clean: true,
        dirty: [],
        tail: "npm ERR! missing lockfile\nnpm ERR! code ENOLOCK",
        checks: [],
      } as never,
      "make test",
      2,
      `${ROOT}/.orca/pi/doctor/report.md`,
    ),
  ],
  [
    "an install",
    HEALTH,
    installedSays({
      setup: true,
      checks: [{ id: "e2e", run: "make e2e", timeout: 1800, gate: "final" }],
      leftOut: [{ id: "lint", why: "failed on the main branch (exit code 1)" }],
      alwaysRun: [],
      secrets: ".npmrc\n.env.local",
      secretsDir: `${ROOT}/.orca/secrets`,
      replaced: [
        `${ROOT}/.orca/pi/doctor/replaced/setup-20261228-101500.123-ab12cd34`,
        `${ROOT}/.orca/pi/doctor/replaced/checks-20261228-101500.125-ef56ab78.json`,
      ],
    }),
  ],
  ...(
    [
      ["a script that still works", { over: false }],
      ["a script that still works, with nothing else to do", { over: true }],
    ] as const
  ).map(([name, facts]): [string, RowSource, NoticeData] => [
    name,
    HEALTH,
    keptSays({ seconds: 42, check: "make test", ...facts }),
  ]),
  [
    "checks that still pass, with something the agent left open",
    HEALTH,
    nothingProposed({
      kept: true,
      builds: true,
      leftOut: ["lint", "e2e", "types", "docs"],
      open: `The script links no .env.local.\n${CAUSE.slice(0, 200)}`,
      report: `${ROOT}/.orca/pi/doctor/report.md`,
    }),
  ],
  [
    "a pass that kept the script and proved no check",
    HEALTH,
    nothingProposed({
      kept: false,
      builds: false,
      leftOut: ["lint"],
      open: undefined,
      report: `${ROOT}/.orca/pi/doctor/report.md`,
    }),
  ],
  [
    "a kept script that then failed",
    HEALTH,
    failedAgain(
      {
        rc: 1,
        seconds: 12,
        clean: true,
        dirty: [],
        tail: "npm ERR! network",
        checks: [],
      } as never,
      "Does the build need a database?",
      `${ROOT}/.orca/pi/doctor/report.md`,
    ),
  ],
  ["a signal lost", HEALTH, said(lostPill(CAUSE, "ENOSPC: no space left"))],
  ["the draft of a pull request", GIT, draft()],
  [
    "a setup script that failed",
    GIT,
    {
      level: "warning",
      text: [
        provisionSays(
          {
            setup: {
              outcome: "failed",
              rc: 127,
              seconds: 3,
              tail: "installing the workspace\nline 12: pnpm: command not found",
            },
          } as never,
          "checkout-retries",
        ),
        "Not linked from the secrets folder:",
        secretSays({ path: ".env", outcome: "unignored" } as never),
        secretSays({ path: ".npmrc", outcome: "skipped-exists" } as never),
      ].join("\n"),
    },
  ],
  [
    "a spike whose processes still run",
    OBJECTIVE,
    {
      level: "warning",
      text: spikeLeft(
        { id: "S2", state: "waiting", worktree: SCRATCH },
        { stopped: false, problem: "EPERM", undrained: true },
      ),
    },
  ],
  [
    "an archive that a spike holds up",
    OBJECTIVE,
    {
      level: "warning",
      text: `Not archived: ${spikesOwed(["S2"], "checkout-retries")}`,
    },
  ],
  [
    "a plan that was refused twice",
    OBJECTIVE,
    {
      level: "error",
      text: `Planning failed: the planner's plan broke the rules of a plan twice, so there is none. /obj start tries again.\n${sayRefusals(
        [
          {
            rule: "schema",
            message:
              "The plan does not match its schema: /phases/2/acceptance must be array",
          },
          { rule: "cycle", message: "P3 depends on itself through P4" },
        ] as never,
      )}`,
    },
  ],
];

it("says of files that may have been edited that they may have been", () => {
  const { text } = doctorReport(
    facts([], {
      setup: { ...setup([]), edited: undefined } as SetupStatus,
      checks: { ...checks([]), edited: undefined } as ChecksStatus,
      secrets: 0,
    }),
  );
  expect(text).toMatch(
    /\nSetup script: .* tested 2026-12-20.*, maybe edited since\n/,
  );
  expect(text).toMatch(/\nChecks: .* made 2026-12-20, maybe edited since\n/);
});

it("says no password of the command a kept script was tested with", () => {
  const { text } = keptSays({
    seconds: 1,
    check: "curl https://name:example@host.invalid/ping",
    over: true,
  });
  expect(text).toContain("curl https://host.invalid/ping");
  expect(text).not.toContain("example");
});

/** What names a state of the code, a field or a tag: never in what a person reads. */
const INTERNAL =
  /\b(drifted|derived|unstamped|unignored|skipped-exists|skipped-error|rc|check_rc|generation|baseline unproven|fingerprint|live|FAILED|TIMED OUT|undrained|pr-drafter)\b|\b\w+=\S|\[[a-z-]+\]/;

const rowsOf = (
  source: RowSource,
  data: NoticeData,
  expanded: boolean,
  width: number,
) =>
  renderNotice(plain, source, data, expanded)
    .render(width)
    .map((row) => row.trimEnd());

/** The most rows a notice takes until it is opened. */
const CLOSED_ROWS = { 60: 18, 100: 12 } as const;

describe("what a notice says", () => {
  for (const [name, source, data] of notices)
    for (const width of [60, 100] as const)
      for (const expanded of [false, true])
        it(`${name}, ${expanded ? "opened" : "closed"} at ${width} columns`, () => {
          const shown = shownNotice(data, expanded).text;
          const rows = rowsOf(source, data, expanded, width);
          for (const row of rows)
            expect(visibleWidth(row)).toBeLessThanOrEqual(width);
          // No word of the code's own.
          expect(shown).not.toMatch(INTERNAL);
          // No word is cut in half: every one that was said is on a row, whole.
          const drawn = new Set(rows.join(" ").split(/\s+/));
          for (const word of shown.split(/\s+/).filter(Boolean))
            if (visibleWidth(word) < width - 12)
              expect(drawn, `${word} is cut`).toContain(word);
          // One too long for a row goes over several, and none of it is
          // lost: all that was said is drawn, in its order, with nothing
          // put between.
          const dense = (text: string) => text.replace(/\s+/g, "");
          expect(dense(rows.join("\n"))).toContain(dense(shown));
          // No fact twice: no line, no path and no id is said again.
          const lines = shown.split("\n").filter((line) => line.trim());
          expect(new Set(lines).size).toBe(lines.length);
          // A path with an extension or without (`.orca/setup`), never a
          // command, which has its one slash in front, nor a branch.
          const tokens = shown
            .split(/\s+/)
            .map((word) => word.replace(/^[("'`[]+|[)"'`\],;:.…]+$/g, ""));
          const fact = (token: string) =>
            /^[HS]-\d{14}-\w+$/.test(token) ||
            (token.indexOf("/", 1) > 0 &&
              (/^[/.~]/.test(token) || /\.\w+$/.test(token)));
          for (const token of new Set(tokens.filter(fact)))
            expect(
              tokens.filter((one) => one === token),
              `${token} twice`,
            ).toHaveLength(1);
          // Nor a file the fixtures name, whatever its shape (`Makefile`, a
          // script without an extension): once at most in what the closed
          // row says, where it may be the example of a count, and once in
          // what opening it adds, the whole list.
          const closed = new Set(shownNotice(data, false).text.split("\n"));
          for (const part of [true, false]) {
            const words = lines
              .filter((line) => closed.has(line) === part)
              .flatMap((line) => line.split(/\s+/))
              .map((word) => word.replace(/^[("'`[]+|[)"'`\],;:.…]+$/g, ""));
            for (const file of SOURCES)
              expect(
                words.filter((one) => one === file).length,
                `${file} twice`,
              ).toBeLessThanOrEqual(1);
          }
          // The first line is the finding: no path, no version.
          expect(lines[0]).not.toMatch(/^\/|^\S+\/\S+\/|^Orca[: ]\S*\d/);
          if (!expanded)
            expect(rows.length).toBeLessThanOrEqual(CLOSED_ROWS[width]);
        });

  it("says what is open of health as rows of the notifications: the finding alone, with no file, id or word of the code", () => {
    const dir = `${ROOT}/.orca/pi/health`;
    const rows = (live: Parameters<typeof liveIssues>[0]) =>
      healthNotifications(
        listHealth({
          live: liveIssues(live),
          project: {
            dir,
            records: {
              signals: [],
              entries: [
                entry("orca"),
                entry("project", {
                  id: "H-20261224101500-77aa01bc",
                  title: "The lint check reads a stale cache",
                }),
              ],
              marks: new Map(),
              unread: { version: 0, broken: 0 },
            },
          },
        } as never).items,
      ).map(({ urgency, title, reason }) => `${urgency} ${title}: ${reason}`);
    const drifted = rows({
      setup: setup(nine.setup),
      checks: checks(nine.checks),
      locks: [
        {
          objective: "20261225-100000-checkout-retries",
          name: "executor",
          directory: `${dir}/x`,
        },
      ],
    } as never);
    expect(drifted).toEqual([
      "info your project: The checks may be out of date",
      "info your project: The setup script may be out of date",
      "info your project: An older Orca left a lock on 20261225-100000-checkout-retries: its build cannot start",
      "info Orca itself: Fix phases lost the end of long problem descriptions",
      "info your project: The lint check reads a stale cache",
    ]);
    const absent = rows({
      setup: { state: "absent" },
      checks: { state: "absent" },
      locks: [],
    } as never);
    expect(absent.slice(0, 2)).toEqual([
      "needs your project: No checks yet: a build cannot start",
      "info your project: No setup script yet: new worktrees get only the files git tracks",
    ]);
    for (const row of [...drifted, ...absent]) {
      expect(row).not.toMatch(INTERNAL);
      expect(row).not.toMatch(/[HS]-\d{14}|\.orca\/|\.json/);
      for (const file of SOURCES) expect(row).not.toContain(file);
    }
  });

  it("shortens a text between its words only, whatever their length", () => {
    // Against what went in, not against what came out.
    const path = `packages/${"deep/".repeat(60)}file.ts`;
    expect(path.length).toBeGreaterThan(200);
    expect(atWords(path, 200)).toBe(path);
    expect(atWords(`${path}, and more of it`, 200)).toBe(`${path}…`);
    const said = "one two three four";
    for (let limit = 1; limit <= said.length; limit++) {
      const cut = atWords(said, limit);
      const words = cut.replace(/…$/, "").split(" ");
      expect(said.split(" ").slice(0, words.length)).toEqual(words);
    }
  });

  it("is, for the doctor, the finding and what to do, and under it the rest", () => {
    const seven = {
      setup: [...both, "package.json", "bun.lock", "tools/bootstrap.sh"],
      checks: [...both, "biome.json", "vitest.config.ts"],
    };
    const report = doctorReport(
      facts([item("orca")], {
        setup: setup(seven.setup),
        checks: checks(seven.checks),
        secrets: 2,
      }),
    );
    expect(rowsOf(HEALTH, report, false, 100)).toEqual([
      " Health ! Setup script and checks may be out of date · builds still work",
      "          7 files they were made from have changed, including Makefile and ci.yml.",
      "          /health setup keeps the script if it still works, remakes the checks, and asks first.",
      "",
      "          1 saved report about Orca itself, from an older version (215fb4c); may be fixed:",
      "          Fix phases lost the end of long problem descriptions.",
      `          /health fix ${ID} shows it.`,
    ]);
    expect(rowsOf(HEALTH, report, true, 100).slice(7)).toEqual([
      "",
      "          Changed, and used for both:",
      "            Makefile",
      "            .github/workflows/ci.yml",
      "          Changed, and used for the setup script:",
      "            package.json",
      "            bun.lock",
      "            tools/bootstrap.sh",
      "          Changed, and used for the checks:",
      "            biome.json",
      "            vitest.config.ts",
      "",
      "          Setup script: .orca/setup · 37 lines · tested 2026-12-20, which took 42 s",
      "          Checks: .orca/checks.json · 2 checks (1 only at the end of a build) · made 2026-12-20",
      "          Secrets folder: 2 files (.orca/secrets)",
      "          Orca 110263d of 2026-12-25",
      "          /Users/somebody/.pi/agent/git/github.com/somebody/orca.pi",
    ]);
  });

  it("says of each report what its command does, which for some is more than showing it", () => {
    const current: ReportFacts["repository"] = {
      setup: { ...setup([]), state: "current" } as SetupStatus,
      checks: { ...checks([]), state: "current" } as ChecksStatus,
      secrets: 0,
    };
    const report = doctorReport(
      facts(
        [
          item("project", { id: "H-20261224101500-77aa01bc" }),
          item("project", {
            id: "H-20261224101600-77aa01bd",
            title: "The lint check reads a stale cache",
          }),
        ],
        current,
      ),
    );
    expect(report.closed?.split("\n")).toEqual([
      "2 saved reports about your project:",
      "Fix phases lost the end of long problem descriptions.",
      "  /health fix H-20261224101500-77aa01bc starts an objective that fixes it, and marks the report done.",
      "The lint check reads a stale cache.",
      "  /health fix H-20261224101600-77aa01bd starts an objective that fixes it, and marks the report done.",
    ]);
  });

  it("goes on saying what keeps something from starting once it was dismissed, and where a question waits", () => {
    const current: ReportFacts["repository"] = {
      setup: { ...setup([]), state: "current" } as SetupStatus,
      checks: { ...checks([]), state: "current" } as ChecksStatus,
      secrets: 0,
    };
    const lock: HealthItem = {
      id: "lock:20261225-100000-checkout-retries:executor",
      kind: "live",
      state: "dismissed",
      open: false,
      title:
        "An older Orca left a lock on 20261225-100000-checkout-retries: its build cannot start",
      about: "project",
      dir: `${ROOT}/.orca/pi/health`,
      seen: 1,
      live: {
        state: "legacy",
        fix: "manual",
        advice:
          "Once no Pi with an older Orca runs on this repository, delete the folder /x/executor",
      },
    } as never;
    const report = doctorReport({
      ...facts([lock], current),
      waits: "outside",
    });
    expect(report.level).toBe("warning");
    expect(report.closed?.split("\n")).toEqual([
      "An older Orca left a lock on 20261225-100000-checkout-retries: its build cannot start. You dismissed this warning",
      "Once no Pi with an older Orca runs on this repository, delete the folder /x/executor.",
      "",
      "A question about the setup waits for your reply in the chat outside this objective.",
    ]);
    expect(report.text).not.toMatch(/No open problems|up to date\./);
  });

  it("says that all is well in one line, and never beside something that is not", () => {
    const current: ReportFacts["repository"] = {
      setup: { ...setup([]), state: "current" } as SetupStatus,
      checks: { ...checks([]), state: "current" } as ChecksStatus,
      secrets: 0,
    };
    expect(
      rowsOf(HEALTH, doctorReport(facts([], current)), false, 100),
    ).toEqual([" Health ✓ Setup and checks are up to date. No open problems."]);
    // What could not be read is no "up to date".
    const unread = doctorReport({
      ...facts([], undefined),
      unread: "git did not answer",
    });
    expect(unread.level).toBe("warning");
    expect(unread.text).not.toMatch(/up to date|No open problems/);
    const records = doctorReport({
      ...facts([], current),
      listing: {
        ...listing([]),
        unread: [{ dir: "/h", version: 2, broken: 1 }],
      },
    });
    expect(records.level).toBe("warning");
    expect(records.text).not.toMatch(/up to date|No open problems/);
    // A report seen on the Orca that runs says nothing of versions.
    const here = doctorReport({
      ...facts([item("orca")], current),
      seenOn: () => "running",
    });
    expect(here.closed).toBe(
      [
        "1 saved report about Orca itself:",
        "Fix phases lost the end of long problem descriptions.",
        `/health fix ${ID} shows it.`,
      ].join("\n"),
    );
  });
});

describe("the names of commands and tools", () => {
  const root = fileURLToPath(new URL("../../../src", import.meta.url));
  const files = (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((name) => /\.(ts|md)$/.test(name))
    .map((name) => ({
      name,
      text: fs.readFileSync(path.join(root, name), "utf8"),
    }));
  /** The lines of `text` that are no comment: what runs, and what is said. */
  const said = (text: string) =>
    text.split("\n").filter((line) => !/^\s*(\/\/|\/?\*)/.test(line));

  it("has no old name left in what ships, but where a chat from before is drawn", () => {
    expect(files.length).toBeGreaterThan(100);
    // A command of before is a slash and its name where a line could begin:
    // after a path's segment it is a directory, and after `/git ` it has no slash.
    const old =
      /\/orca doctor|orca_doctor|pr_open|(?<![\w./}-])[/:](worktree|pr|commit|wt)(?![\w/-])|(?<=\\[nt])\/(worktree|pr|commit|wt)\b|\/git worktree merge/;
    const found = files.flatMap(({ name, text }) =>
      text
        .split("\n")
        .filter((line) => old.test(line))
        .map((line) => `${name}: ${line.trim()}`),
    );
    expect(found).toEqual([
      'session/github/tool.ts: export const OLD_PR_TOOL = "pr_open";',
      'workflows/orca/renderers.ts: const OLD_ANSWER_TOOL = "orca_doctor";',
    ]);
  });

  it("calls nothing the doctor in what a person or a model reads", () => {
    const found = files.flatMap(({ name, text }) =>
      said(text)
        .filter((line) =>
          /\b[Tt]he doctor\b|\bdoctor's|\bdoctor question|"Doctor"/.test(line),
        )
        .map((line) => `${name}: ${line.trim()}`),
    );
    expect(found).toEqual([
      'workflows/orca/renderers.ts: toolPresentation(OLD_ANSWER_TOOL, "Doctor", { source: ORCA });',
    ]);
  });
});
