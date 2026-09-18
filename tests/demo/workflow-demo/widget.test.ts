import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewResult } from "../../../demo/workflow-demo/contracts.ts";
import {
  describeEvent,
  hideRun,
  POLL_INTERVAL_MS,
  renderRunLines,
  WIDGET_KEY,
  watchRun,
} from "../../../demo/workflow-demo/widget.ts";
import { appendJournal } from "../../../src/core/workflow/store.ts";
import type {
  JournalEvent,
  WorkflowHandle,
  WorkflowResult,
} from "../../../src/core/workflow/types.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-widget-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const at = "2026-09-07T10:00:00.000Z";

describe("describeEvent", () => {
  it("renders every journal event on one line", () => {
    const events: JournalEvent[] = [
      {
        type: "run_start",
        at,
        name: "review-demo",
        args: {},
        phases: ["A", "B"],
      },
      { type: "phase_start", at, title: "A" },
      { type: "log", at, phase: "A", message: "scoped" },
      { type: "log", at, message: "between" },
      {
        type: "agent",
        at,
        id: "x-1",
        phase: "B",
        name: "file-reviewer",
        outputFile: "/o",
      },
      { type: "gate", at, name: "typecheck", ok: true },
      { type: "gate", at, name: "typecheck", ok: false, detail: "TS2322" },
      { type: "phase_end", at, title: "A", status: "completed", output: {} },
      { type: "phase_end", at, title: "A", status: "failed", error: "boom" },
      { type: "phase_end", at, title: "A", status: "aborted" },
      { type: "run_end", at, status: "completed", value: {} },
      { type: "run_end", at, status: "failed", error: "boom" },
      { type: "run_end", at, status: "aborted" },
    ];

    expect(events.map(describeEvent)).toEqual([
      "run started (phases: A, B)",
      "phase A started",
      "  [A] scoped",
      "  [workflow] between",
      "  [B] spawned file-reviewer as x-1",
      "gate typecheck ok",
      "gate typecheck failed: TS2322",
      "phase A completed",
      "phase A failed: boom",
      "phase A aborted",
      "run completed",
      "run failed: boom",
      "run aborted",
    ]);
  });
});

describe("renderRunLines", () => {
  const base = {
    name: "review-demo",
    id: "20260907-100000-review-demo-abc123",
    journalFile: "/proj/.pi/workflows/run.jsonl",
    cwd: "/proj",
  };

  it("shows the header, the relative journal path, and the events", () => {
    const lines = renderRunLines({
      ...base,
      events: [{ type: "phase_start", at, title: "Scope" }],
    });

    expect(lines).toEqual([
      "review-demo 20260907-100000-review-demo-abc123 · running",
      "journal: .pi/workflows/run.jsonl",
      "phase Scope started",
    ]);
  });

  it("keeps the newest events and counts the elided ones", () => {
    const events: JournalEvent[] = Array.from({ length: 15 }, (_, i) => ({
      type: "log",
      at,
      message: `m${i}`,
    }));

    const lines = renderRunLines({ ...base, events });

    expect(lines[2]).toBe("… 3 earlier event(s)");
    expect(lines[3]).toBe("  [workflow] m3");
    expect(lines.at(-1)).toBe("  [workflow] m14");
    expect(lines).toHaveLength(15);
  });

  it("lists the findings of a completed run and the status of a failed one", () => {
    const completed = renderRunLines({
      ...base,
      events: [],
      result: {
        status: "completed",
        value: {
          findings: [
            { file: "a.ts", line: 3, severity: "high", summary: "off by one" },
          ],
        },
      },
    });
    expect(completed[0]).toContain("· completed");
    expect(completed.slice(2)).toEqual([
      "findings: 1",
      "  a.ts:3 [high] off by one",
    ]);

    const failed = renderRunLines({
      ...base,
      events: [],
      result: { status: "failed", error: "boom", phase: "Review" },
    });
    expect(failed[0]).toContain("· failed");
    expect(failed).toHaveLength(2);
  });
});

describe("watchRun and hideRun", () => {
  /** Records every `setWidget` call; the only UI surface the demo touches. */
  function fakeCtx(cwd: string) {
    const widgets: Array<{ key: string; content: string[] | undefined }> = [];
    const ctx = {
      cwd,
      ui: new Proxy(
        {},
        {
          get(_target, property) {
            if (property === "setWidget") {
              return (key: string, content: string[] | undefined) => {
                widgets.push({ key, content });
              };
            }
            throw new Error(`demo touched ctx.ui.${String(property)}`);
          },
        },
      ),
    } as unknown as ExtensionContext;
    return { ctx, widgets };
  }

  function fakeRun(cwd: string) {
    const journalFile = path.join(cwd, "run.jsonl");
    fs.writeFileSync(journalFile, "", "utf8");
    let settle: (result: WorkflowResult<ReviewResult>) => void = () => {};
    const done = new Promise<WorkflowResult<ReviewResult>>((resolve) => {
      settle = resolve;
    });
    const run: WorkflowHandle<ReviewResult> = {
      id: "run-1",
      journalFile,
      metadataFile: path.join(cwd, "run.json"),
      wait: () => done,
      kill: () => {},
      drain: async () => {},
    };
    return { run, journalFile, settle };
  }

  it("renders at once, re-renders when the journal grows, and renders the result last", async () => {
    const cwd = makeTempDir();
    const { ctx, widgets } = fakeCtx(cwd);
    const { run, journalFile, settle } = fakeRun(cwd);

    watchRun(ctx, run, "review-demo");

    expect(widgets).toHaveLength(1);
    expect(widgets[0]?.key).toBe(WIDGET_KEY);
    expect(widgets[0]?.content?.[0]).toBe("review-demo run-1 · running");

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS + 50));
    expect(widgets).toHaveLength(1); // nothing new: no re-render

    appendJournal(journalFile, { type: "phase_start", at, title: "Scope" });
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS + 50));
    expect(widgets).toHaveLength(2);
    expect(widgets[1]?.content).toContain("phase Scope started");

    settle({ status: "aborted", phase: "Scope" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(widgets).toHaveLength(3);
    expect(widgets[2]?.content?.[0]).toBe("review-demo run-1 · aborted");

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS + 50));
    expect(widgets).toHaveLength(3); // the poll stopped with the run

    hideRun(ctx);
    expect(widgets[3]).toEqual({ key: WIDGET_KEY, content: undefined });
  });
});
