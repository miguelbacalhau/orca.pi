import { describe, expect, it } from "vitest";
import {
  commandLine,
  phaseMark,
  renderDecisions,
  renderObjective,
  renderPhases,
  renderReport,
} from "../../../src/workflows/orca/documents.ts";
import { emptyReport } from "../../../src/workflows/orca/objective.ts";
import {
  decision,
  draft,
  installed,
  objective,
  phase,
  SHA,
} from "./objective-fixture.ts";

describe("objective documents", () => {
  it("renders the objective with its ids, and what is not written yet", () => {
    const markdown = renderObjective(objective());
    expect(markdown).toContain("# Two files");
    expect(markdown).toContain(
      "Objective `20261106-120000-two-files` · branch `feature/two-files`",
    );
    expect(markdown).toContain("Base: `main` (aaaaaaa)");
    expect(markdown).toContain(
      "## Requirements\n\n- R1: Deliver a.txt\n- R2: Deliver b.txt",
    );
    expect(markdown).toContain("- C1: Write nothing outside a.txt and b.txt");
    const fresh = renderObjective(
      objective({ outcome: "", requirements: [], constraints: [] }),
    );
    expect(fresh).toContain("## Outcome\n\nNot written yet.");
    expect(fresh).toContain("## Requirements\n\nNone yet.");
    expect(
      renderObjective(
        objective({
          archive: {
            outcome: "set-aside",
            at: "2026-11-07",
            ref: "refs/orca/archive/two-files",
          },
        }),
      ),
    ).toContain(
      "Archived: set aside, 2026-11-07; tip kept at `refs/orca/archive/two-files`",
    );
  });
  it("groups decisions by state", () => {
    const markdown = renderDecisions([
      decision(),
      decision({
        id: "D2",
        question: "Tabs?",
        state: "open",
        decision: undefined,
        why: undefined,
        options: [],
        source: "P3 round 2 (dispute)",
      }),
    ]);
    expect(markdown).toBe(
      [
        "# Decisions\n",
        "## Open\n\n### D2: Tabs?\n\nSource: P3 round 2 (dispute)\n",
        "## Decided\n\n### D1: Which line ending?\n\nSource: discussion\n\nOptions:\n- LF\n- CRLF\n\nDecision: LF\n\nWhy: The repository uses LF\n",
        "## Deferred\n\nNone.\n",
      ].join("\n"),
    );
  });
  it("marks each phase's state as the surfaces do", () => {
    expect(phaseMark(phase(1, { state: "done", commit: SHA }))).toBe(
      "✓ done bbbbbbb",
    );
    expect(
      phaseMark(
        phase(1, { state: "active", executor: { kind: "run", run: "r-1" } }),
      ),
    ).toBe("● active · run r-1");
    expect(phaseMark(phase(1))).toBe("◌ pending");
    expect(phaseMark(phase(1, { state: "blocked", blockedOn: "D7" }))).toBe(
      "✕ blocked on D7",
    );
  });
  it("renders an installed plan or a proposal", () => {
    const markdown = renderPhases(
      installed([
        phase(1, { state: "done", commit: SHA }),
        phase(2, { dependencies: ["P1"] }),
      ]),
    );
    expect(markdown).toContain(
      "Installed 2026-11-06T13:00:00.000Z from proposal 1.",
    );
    expect(markdown).toContain("2 phases: 1 done.");
    expect(markdown).toContain(
      "### P2: Create b\n\n◌ pending\n\nb.txt exists\n\nDepends on: P1\n\nRealizes: R2",
    );
    expect(markdown).toContain("- `A2`: `test -f b.txt`");
    expect(markdown).toContain("## Interfaces\n\n- Each file holds one line");
    expect(markdown).toContain(
      "## Constraints\n\n- P1 writes a.txt, P2 b.txt (C1)",
    );
    expect(renderPhases(draft(), "Proposed plan 2")).toContain(
      "# Proposed plan 2\n\nProposed; not installed.",
    );
    expect(renderPhases(undefined)).toBe(
      "# Phases\n\nNo plan installed yet.\n",
    );
  });
  it("quotes command arguments that need it", () => {
    expect(
      commandLine({
        id: "x",
        command: "bash",
        args: ["-c", "bun run ci"],
        timeout: 1,
      }),
    ).toBe('bash -c "bun run ci"');
  });
  it("renders the report with the deliverable, phases, blocked and follow-ups", () => {
    const plan = installed([
      phase(1, { state: "done", commit: SHA, executor: { kind: "loop" } }),
      phase(2, {
        state: "blocked",
        blockedOn: "D2",
        executor: { kind: "loop" },
      }),
    ]);
    const decisions = [
      decision(),
      decision({
        id: "D2",
        question: "Tabs?",
        state: "open",
        decision: undefined,
      }),
    ];
    const markdown = renderReport(
      {
        ...emptyReport(),
        deliverable: {
          state: "unverified",
          phase: "P1",
          commit: SHA,
          why: "committed anyway",
        },
        phases: [
          {
            id: "P1",
            executor: { kind: "loop" },
            commit: SHA,
            decisions: ["D1"],
            rounds: 2,
            repairs: 1,
            declines: [{ finding: "F-1", reason: "Out of scope" }],
            unresolved: [],
            checks: [
              { id: "typecheck", passed: true },
              { id: "test", passed: false },
            ],
            usage: {
              input: 1200,
              output: 300,
              cacheRead: 0,
              cacheWrite: 0,
              cost: 0.5,
            },
          },
        ],
        followUps: [{ id: "F1", text: "Tidy names", source: "P1 review r2" }],
      },
      { objective: objective(), decisions, plan },
    );
    expect(markdown).toContain(
      "Deliverable `feature/two-files`: unverified — P1 (bbbbbbb) committed anyway",
    );
    expect(markdown).toContain("### P1 (loop) bbbbbbb");
    expect(markdown).toContain("Checks: typecheck ✓, test ✕");
    expect(markdown).toContain("- F-1: Out of scope");
    expect(markdown).toContain(
      "## Blocked\n\n- P2 Create b: waits on D2 (Tabs?)",
    );
    expect(markdown).toContain(
      "## Follow-ups\n\n- F1: Tidy names (P1 review r2)",
    );
    const empty = renderReport(emptyReport(), {
      objective: objective(),
      decisions: [],
    });
    expect(empty).toContain("Deliverable `feature/two-files`: verified");
    expect(empty).toContain("## Phases\n\nNone built yet.");
    expect(empty).toContain("## Blocked\n\nNone.");
  });
});
