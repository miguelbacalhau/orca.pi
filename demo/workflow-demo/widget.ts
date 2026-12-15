import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type JournalEvent,
  readJournal,
  type WorkflowHandle,
  type WorkflowResult,
} from "../../src/core/workflow/api.ts";
import type { ReviewResult } from "./contracts.ts";

/**
 * The demo's logging surface: a widget above the editor that tails the run's
 * journal. `core/workflow` prints nothing on its own, so this file is where
 * the demo decides what the user sees, and every other workflow makes the
 * same decision for itself.
 */

/** The widget slot this demo owns; a new run replaces the previous one. */
export const WIDGET_KEY = "workflow-demo";

/** How many journal events the widget shows, newest last. */
const MAX_EVENT_LINES = 12;

/** Fast enough to read as live, slow enough to cost nothing. */
export const POLL_INTERVAL_MS = 500;

/** One line per journal event, in the journal's vocabulary. */
export function describeEvent(event: JournalEvent): string {
  switch (event.type) {
    case "checkpoint":
      return `step ${event.checkpoint.id} ${event.checkpoint.status} (attempt ${event.checkpoint.attempt})`;
    case "run_start":
      return `run started (phases: ${event.phases.join(", ") || "none"})`;
    case "phase_start":
      return `phase ${event.title} started`;
    case "phase_end":
      return event.status === "failed"
        ? `phase ${event.title} failed: ${event.error}`
        : `phase ${event.title} ${event.status}`;
    case "agent":
      return `  [${event.phase}] spawned ${event.name} as ${event.sessionId}`;
    case "gate":
      return event.ok
        ? `gate ${event.name} ok`
        : `gate ${event.name} failed: ${event.detail ?? ""}`.trimEnd();
    case "log":
      return `  [${event.phase ?? "workflow"}] ${event.message}`;
    case "run_end":
      return event.status === "failed"
        ? `run failed: ${event.error}`
        : `run ${event.status}`;
  }
}

/** The lines the widget shows for a run, given its journal and, once known, its result. */
export function renderRunLines(params: {
  name: string;
  id: string;
  /** Journal path, shown relative to `cwd`. */
  journalFile: string;
  cwd: string;
  events: JournalEvent[];
  result?: WorkflowResult<ReviewResult>;
}): string[] {
  const { name, id, journalFile, cwd, events, result } = params;
  const status = result?.status ?? "running";
  const lines = [
    `${name} ${id} · ${status}`,
    `journal: ${path.relative(cwd, journalFile) || journalFile}`,
  ];
  const shown = events.slice(-MAX_EVENT_LINES);
  if (shown.length < events.length) {
    lines.push(`… ${events.length - shown.length} earlier event(s)`);
  }
  for (const event of shown) lines.push(describeEvent(event));
  if (result?.status === "completed") {
    lines.push(`findings: ${result.value.findings.length}`);
    for (const finding of result.value.findings) {
      lines.push(
        `  ${finding.file}:${finding.line} [${finding.severity}] ${finding.summary}`,
      );
    }
  }
  return lines;
}

/**
 * Shows `run` in the widget until it settles, re-rendering when the journal
 * grows. The widget stays up with the final state so the result can be read;
 * `/workflow-demo-hide` (or the next run) takes it down.
 */
export function watchRun(
  ctx: ExtensionContext,
  run: WorkflowHandle<ReviewResult>,
  name: string,
): void {
  let eventCount = -1;
  const render = (result?: WorkflowResult<ReviewResult>): void => {
    const events = readJournal(run.journalFile);
    if (result === undefined && events.length === eventCount) return;
    eventCount = events.length;
    ctx.ui.setWidget(
      WIDGET_KEY,
      renderRunLines({
        name,
        id: run.id,
        journalFile: run.journalFile,
        cwd: ctx.cwd,
        events,
        result,
      }),
    );
  };

  render();
  const timer = setInterval(render, POLL_INTERVAL_MS);
  timer.unref?.();
  void run.wait().then((result) => {
    clearInterval(timer);
    render(result);
  });
}

/** Takes the widget down. */
export function hideRun(ctx: ExtensionContext): void {
  ctx.ui.setWidget(WIDGET_KEY, undefined);
}
