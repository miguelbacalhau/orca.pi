import { smallerScope } from "../../agents/instructions.ts";
import type { CheckEvidence } from "../../core/execution/api.ts";
import { wordsCapped } from "../../core/layout/api.ts";
import type { Brief, Spec } from "./contracts.ts";
import { DESIGN_REMOVED } from "./objective-spec.ts";
import { agentCheck, cutOutput, excerpt } from "./prompts.ts";

/**
 * What the final inspector is asked, from the context of its step alone, so a
 * resume asks the same. The prompt has what is judged, the brief, each entry
 * once and whole, and first; whatever is long and only looked up is a file
 * that the attempt owns, with an index that says what is in each. A request
 * that has it all is several times as long, and the harness then cuts from the
 * inspector's context the very entries it judges. Pure.
 */

/** What the implementer of a done phase said, turn by turn: reported, not proven. */
export interface BuilderReport {
  phase: string;
  title: string;
  turns: Array<{ turn: string; reported: string }>;
}
/** The context of an inspection, which is journaled as the step's input. */
export interface InspectionContext {
  spec: Spec;
  /** By every id that asked; of the same command there is one run (`ranAs`). */
  checks: ReadonlyArray<CheckEvidence & { ranAs?: string }>;
  commit: string;
  /** The lines that ran, as a shell reads them back. */
  ran: ReadonlyArray<{ id: string; line: string }>;
  /** Where the whole change begins, when git said. */
  base?: string;
  accepted?: ReadonlyArray<{ check: string; why: string }>;
  notRun?: ReadonlyArray<{ id: string; also?: string[]; why: string }>;
  intermittent?: ReadonlyArray<{ id: string; also?: string[]; first: string }>;
  reports?: readonly BuilderReport[];
  /** The entries that alone are judged: those an inspection before this one gave no verdict on, or found open (`after`). */
  judge?: readonly string[];
  /** The decisions that the build made by itself. */
  own?: readonly string[];
  /** What was found before and is open: the inspector says of each whether it is gone. */
  open?: readonly OpenFinding[];
  /** The fix phase that was for all that is open, and changed no file. */
  after?: string;
}
/** A finding that stays open until an inspection says that it is gone. */
export interface OpenFinding {
  id: string;
  /** The entry it is about, `outcome`, or the phase that was committed with it. */
  about: string;
  what: string;
}
type BriefContent = Brief["content"];
interface Entry {
  id: string;
  text: string;
}

/** The most that the prompt shows of one red check's output, and of all of them. */
const RED_SHOWN = 4000;
const RED_ROOM = 24_000;
/** The most of a command: an acceptance command may be a script. */
const LINE_SHOWN = 300;

/** A section of those parts of `body` that are not empty; none without any. */
const section = (title: string, ...body: string[]): string[] => {
  const said = body.filter((part) => part !== "");
  return said.length ? [`## ${title}`, ...said] : [];
};
const list = (lines: readonly string[]): string =>
  lines.map((line) => `- ${line}`).join("\n");
const entries = (all: readonly Entry[]): string =>
  all.map(({ id, text }) => `### ${id}\n\n${text}`).join("\n\n");
const cited = (all: Spec["direction"]): string =>
  list(all.map(({ briefIds, text }) => `${briefIds.join(", ")}: ${text}`));
/** Those of the spec's `all` that are not an entry of the brief once more. */
const beside = (all: Spec["direction"], brief: BriefContent) => {
  const known = [
    ...brief.requirements,
    ...brief.direction,
    ...brief.constraints,
  ];
  return all.filter(
    ({ briefIds, text }) =>
      !known.some((e) => briefIds.includes(e.id) && text === e.text),
  );
};

/** All that is judged, and all that binds: the prompt's first part, and a file. */
const judged = (brief: BriefContent, spec: Spec): string[] => [
  ...section("Outcome", brief.outcome),
  ...section("Requirements", entries(brief.requirements)),
  ...section("Design points", entries(brief.direction)),
  ...section(
    "Constraints",
    entries(brief.constraints),
    cited(beside(spec.constraints, brief)),
  ),
  ...section("Non-goals", list(brief.nonGoals)),
  ...section(
    "Decisions, which bind as the entries do",
    cited(beside(spec.direction, brief)),
  ),
  ...section("Smaller scope, which binds", smallerScope),
];
/** The entries a phase realizes; a design point that the spec lost since says so. */
const realized = ({ requirements, design }: Spec["items"][number]): string =>
  [
    ...requirements,
    ...design.map(({ id, text }) =>
      text === DESIGN_REMOVED ? `${id}, which the spec has no more` : id,
    ),
  ].join(", ") || "none";

/** How the run of a failed check ended. */
const ended = ({ killed, code }: CheckEvidence): string =>
  killed ? "ran out of time" : `exit code ${code}`;
/** A file of the request, by its path in the request's directory. */
export interface InspectionFile {
  file: string;
  holds: string;
  text: string;
}
/** The files beside the prompt: each whole, whatever its length. */
export function inspectionFiles(
  brief: BriefContent,
  { spec, checks, ran, reports = [] }: InspectionContext,
): InspectionFile[] {
  const commands = (all: Spec["finalAcceptance"]) =>
    list(all.map(agentCheck).map(({ id, run }) => `${id}: ${run}`));
  const plan = [
    ...section("Interfaces", list(spec.interfaces)),
    ...section("Assumptions", list(spec.assumptions)),
    ...section("Risks", list(spec.risks)),
    ...section("Final acceptance", commands(spec.finalAcceptance)),
  ];
  const phases = [
    ...section(
      "The commands meant to prove each requirement",
      list(
        spec.requirements.map(
          (r) => `${r.id}: ${r.acceptanceIds.join(", ") || "none"}`,
        ),
      ),
    ),
    ...spec.items.flatMap((item) => [
      `## ${item.id} ${item.title}`,
      (item as { goal?: string }).goal ?? "",
      list([
        ...((item as { source?: string }).source === "verify"
          ? [
              "A fix phase of an earlier final acceptance: its commands may be copies of other phases'",
            ]
          : []),
        `Realizes: ${realized(item)}`,
        `Depends on: ${item.dependencies.join(", ") || "none"}`,
        `Files it was expected to change: ${item.files.join(", ") || "not said"}`,
      ]),
      commands(item.acceptance),
    ]),
  ];
  return [
    {
      file: "brief.md",
      holds:
        "the outcome, every entry and every decision, word for word as above",
      text: judged(brief, spec),
    },
    {
      file: "phases.md",
      holds:
        "each phase's goal, entries, files and acceptance commands, and the commands meant to prove each requirement",
      text: phases,
    },
    {
      file: "plan.md",
      holds:
        "the plan's interfaces, assumptions, risks and final acceptance commands",
      text: plan,
    },
    ...reports.map(({ phase, title, turns }) => ({
      file: `reports/${phase}.md`,
      holds: `what the implementer of ${phase} said at the end of each turn`,
      text: [
        `# ${phase} ${title}`,
        ...turns.flatMap((t) => [`## ${t.turn}`, t.reported]),
      ],
    })),
    ...ownRuns(checks).map((check, n) => ({
      // Numbered: two ids may differ in case alone.
      file: `checks/${n + 1}-${check.id}.txt`,
      holds: `all that ${check.id} printed`,
      text: [
        `Command: ${ran.find((c) => c.id === check.id)?.line ?? check.id}`,
        `Result: ${check.ok ? "passed" : `failed, ${ended(check)}`}`,
        `The files it wrote, if any: ${check.output}`,
        "All that it printed:",
        check.detail,
      ],
    })),
  ].map(({ text, ...file }) => ({
    ...file,
    text: `${text.filter((part) => part !== "").join("\n\n")}\n`,
  }));
}

/** The runs there were; a result under another id is one of them. */
const ownRuns = (checks: InspectionContext["checks"]) =>
  checks.filter((c) => !c.ranAs);

/** The prompt, with the files of `inspectionFiles` in `directory`. */
export function inspectionPrompt(
  brief: BriefContent,
  context: InspectionContext,
  directory: string,
): string {
  const { spec, checks, ran, judge, base, commit, after } = context;
  const { own = [], open = [] } = context;
  const files = inspectionFiles(brief, context);
  const of = (kind: string) => files.filter((f) => f.file.startsWith(kind));
  const runs = ownRuns(checks);
  const red = runs.filter((c) => !c.ok);
  const shown = Math.min(RED_SHOWN, Math.floor(RED_ROOM / (red.length || 1)));
  const result = (check: CheckEvidence): string => {
    const { id, ok } = check;
    const accepted = context.accepted?.find((a) => a.check === id);
    const once = context.intermittent?.find(
      (i) => i.id === id || i.also?.includes(id),
    );
    if (accepted) return `failed (${ended(check)}), accepted: ${accepted.why}`;
    if (once)
      return `intermittent: passed as it was run again; the first run ${once.first}`;
    return ok ? "passed" : `FAILED (${ended(check)})`;
  };
  return [
    `# Final inspection of: ${brief.title}`,
    `The delivery is commit ${commit}.${base ? ` The whole change is \`git diff ${base} ${commit}\`.` : ""}`,
    ...(after
      ? [
          `An inspection of this very commit found the delivery short. Fix phase ${after} was to repair that and changed no file: what it looked at and why is in reports/${after}.md, reported and not proven.${judge?.length ? ` \`judge\`: ${judge.join(", ")}. Judge ${judge.length === 1 ? "that entry" : "those"} anew, and no other.` : " `judge` is empty: judge no entry."} Everything else was judged and stays as it is. The failed checks ran once more: say anew in \`excused\` which of them say nothing of the delivery.`,
        ]
      : []),
    ...(judge && !after
      ? [
          `\`judge\`: an inspection before yours said nothing of ${judge.join(", ")}. Judge ${judge.length === 1 ? "that entry" : "those"} and no other.`,
        ]
      : []),
    ...section(
      "Findings that are open",
      list(open.map((o) => `${o.id}, under ${o.about}: ${o.what}`)),
      "Say in `open` of each whether it is gone.",
    ).slice(0, open.length ? undefined : 0),
    ...judged(brief, spec),
    ...section("Decisions that the build made by itself", own.join(", ")),
    ...section(
      "Checks that ran on this commit",
      list(
        runs.flatMap((c) => {
          const line = wordsCapped(
            ran.find((r) => r.id === c.id)?.line ?? c.id,
            LINE_SHOWN,
          );
          // One line for a run, but for ids that are not judged alike: a
          // failure is accepted by the id.
          const asked = [c, ...checks.filter((o) => o.ranAs === c.id)];
          return [...new Set(asked.map(result))].map((said) => {
            const ids = asked.filter((o) => result(o) === said);
            const once = ids.includes(c) ? "" : ` (the run of ${c.id})`;
            return `${ids.map((o) => o.id).join(", ")}: ${said}${once}: ${line}`;
          });
        }),
      ),
      "A command that ends in … is longer: its file has all of it.",
    ),
    ...section(
      "Checks that were not run",
      list(
        (context.notRun ?? []).map(
          ({ id, also = [], why }) => `${[id, ...also].join(", ")}: ${why}`,
        ),
      ),
    ),
    ...section(
      "What the failed checks printed",
      ...red.map((c) => {
        const detail = excerpt(c.detail.trim(), shown);
        const cut = detail !== c.detail.trim();
        return [
          `### ${c.id}`,
          detail || "Nothing.",
          ...(cut
            ? [
                `Cut: ${cutOutput} All of it is in checks/${runs.indexOf(c) + 1}-${c.id}.txt.`,
              ]
            : []),
          `The files it wrote, if any: ${c.output}`,
        ].join("\n\n");
      }),
    ),
    ...section(
      "Phases that built it",
      list(spec.items.map((i) => `${i.id} ${i.title} (${realized(i)})`)),
    ),
    ...section(
      "Files",
      `They are in ${directory}, outside the worktree. Open what you need, and change none.`,
      list([
        ...files
          .filter((f) => !f.file.includes("/"))
          .map((f) => `${f.file}: ${f.holds}`),
        ...(of("reports/").length
          ? [
              `reports/<phase>.md: the \`reports\`, what the implementer of a phase said at the end of each of its turns, in the order the phases were finished: ${of(
                "reports/",
              )
                .map((f) => f.file.slice("reports/".length))
                .join(", ")}`,
            ]
          : []),
        "checks/<n>-<id>.txt: how each check ended, all that it printed, and where the files are that it wrote",
      ]),
    ),
    "Before you answer, make sure that you still have every entry above word for word. Where you do not, read brief.md again.",
  ].join("\n\n");
}
