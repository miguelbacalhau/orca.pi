import { describe, expect, it } from "vitest";
import { smallerScope } from "../../../src/agents/instructions.ts";
import {
  type InspectionContext,
  inspectionFiles,
  inspectionPrompt,
} from "../../../src/workflows/orca/inspection.ts";
import {
  objectiveBrief,
  verificationSpec,
} from "../../../src/workflows/orca/objective-spec.ts";
import { decision, installed, objective, phase } from "./objective-fixture.ts";

const SECRET = "Every pane names itself in its own first row";
const spoken = "Looked at both panes. ".repeat(2000).trim();
const intent = objective({
  requirements: [
    { id: "R1", text: "Two panes" },
    { id: "R2", text: "They resize" },
  ],
  design: [{ id: "G1", title: "Own name", text: SECRET }],
  constraints: [{ id: "C1", text: "No new dependency" }],
});
const plan = installed(
  Array.from({ length: 30 }, (_, n) => phase(n + 1, { design: ["G1"] })),
);
const brief = objectiveBrief(intent).content;
const red = `${"passed a case\n".repeat(60_000)}✕ saves a draft\n${"passed a case\n".repeat(60_000)}`;
const ran = (id: string, code: number, detail: string) => ({
  ...{ id, code, detail, ok: code === 0, killed: false },
  output: `/attempt/verification/${id}`,
});
const context: InspectionContext = {
  spec: verificationSpec(intent, [decision()], plan, []),
  checks: [
    ran("lint", 0, "clean\n"),
    ran("A1", 0, ""),
    ran("a1", 2, red),
    ran("known", 1, "old failure"),
  ],
  ran: ["lint", "A1", "a1", "known"].map((id) => ({ id, line: `run ${id}` })),
  commit: "c0ffee",
  base: "ba5e",
  accepted: [{ check: "known", why: "known red at the base" }],
  notRun: [{ id: "art", why: "nothing it reads changed" }],
  reports: plan.phases.map((p) => ({
    phase: p.id,
    title: p.title,
    turns: [{ turn: "implement", reported: `${p.id} ${spoken}` }],
  })),
};
const prompt = inspectionPrompt(brief, context, "/attempt/request");
const files = inspectionFiles(brief, context);
const file = (name: string) => files.find((f) => f.file === name)?.text ?? "";
const count = (text: string, part: string) => text.split(part).length - 1;

describe("the request of a final inspection", () => {
  it("has every entry once and whole, before anything else, however many phases realize it", () => {
    expect(count(prompt, SECRET)).toBe(1);
    const first = prompt.slice(0, prompt.indexOf("## Checks that ran"));
    for (const e of [
      ...[...brief.requirements, ...brief.direction, ...brief.constraints],
    ])
      expect(first).toContain(`### ${e.id}\n\n${e.text}`);
    expect(first).toContain("- D1: ");
    expect(first).toContain(smallerScope);
    // The same again in a file, for one whose context was compacted.
    expect(prompt).toContain("read brief.md again");
    expect(file("brief.md").trim()).toBe(
      first.slice(first.indexOf("## Outcome")).trim(),
    );
  });

  it("stays short whatever was reported and printed, and names the file that has all of it", () => {
    expect(prompt.length).toBeLessThan(20_000);
    expect(prompt).not.toContain("Looked at both panes");
    expect(prompt).toContain("They are in /attempt/request, outside");
    expect(file("reports/P7.md")).toContain(`P7 ${spoken}`);
    expect(prompt).toContain("\n✕ saves a draft\n");
    // Two ids that differ in case alone are two files on every disk.
    expect(prompt).toContain("All of it is in checks/3-a1.txt.");
    expect(file("checks/3-a1.txt")).toContain(red.trim());
    expect(new Set(files.map((f) => f.file)).size).toBe(files.length);
    for (const { id, goal, acceptance } of plan.phases) {
      expect(file("phases.md")).toContain(`## ${id} `);
      expect(file("phases.md")).toContain(goal);
      expect(file("phases.md")).toContain(`- ${acceptance[0].id}: `);
    }
  });

  it("says of a design point that a phase cites and the spec has no more that it is gone", () => {
    const spec = verificationSpec({ ...intent, design: [] }, [], plan, []);
    const less = objectiveBrief({ ...intent, design: [] }).content;
    expect(inspectionPrompt(less, { ...context, spec }, "/r")).toMatch(
      /^- P1 .*G1, which the spec has no more\)$/m,
    );
  });

  it("says of each check what came of it, and whom it asks for what", () => {
    expect(prompt).toContain("- lint: passed: run lint");
    expect(prompt).toContain("- a1: FAILED (exit code 2): run a1");
    expect(prompt).toContain(
      "- known: failed (exit code 1), accepted: known red at the base: run known",
    );
    expect(prompt).toContain("- art: nothing it reads changed");
    expect(prompt).toContain("`git diff ba5e c0ffee`");
    expect(prompt).not.toContain("`judge`");
    const again = { ...context, judge: ["R2"] };
    expect(inspectionPrompt(brief, again, "/attempt/request")).toContain(
      "`judge`: an inspection before yours said nothing of R2. Judge that entry and no other.",
    );
    // Its files are the ones that the first one had.
    expect(inspectionFiles(brief, again)).toEqual(files);
  });

  it("says how a silent check ended and where the files are that it wrote", () => {
    const silent = { ...ran("quiet", 143, "\n"), ok: false, killed: true };
    const asked = { ...context, checks: [silent] };
    const said = inspectionPrompt(brief, asked, "/r");
    expect(said).toContain("- quiet: FAILED (ran out of time)");
    for (const text of [
      said,
      inspectionFiles(brief, asked).find((f) => f.file === "checks/1-quiet.txt")
        ?.text,
    ])
      expect(text).toContain(
        "The files it wrote, if any: /attempt/verification/quiet",
      );
  });

  it("splits the room of the red checks among them", () => {
    const many = Array.from({ length: 60 }, (_, n) => ran(`r${n}`, 1, red));
    const long = inspectionPrompt(brief, { ...context, checks: many }, "/r");
    expect(long.length).toBeLessThan(80_000);
  });

  it("shows the beginning of a command that is a script, and has all of it in the check's file", () => {
    const script = `python3 -c '${"print(1); ".repeat(400)}done()'`;
    const scripts = { ...context, ran: [{ id: "lint", line: script }] };
    const said = inspectionPrompt(brief, scripts, "/r");
    expect(said).toMatch(/^- lint: passed: python3 -c .*…$/m);
    expect(said).not.toContain("done()");
    expect(inspectionFiles(brief, scripts).at(-4)?.text).toContain(script);
  });
});
