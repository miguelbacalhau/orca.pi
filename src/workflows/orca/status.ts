import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { NoticeLevel } from "../../core/notice/api.ts";
import type { RunView } from "./store.ts";

/** The running symbol's frames; every other state has one fixed symbol. */
export const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** Where a run stands, as every Orca surface names it. */
export type RunStatusKind =
  | "running"
  | "needs-input"
  | "unobserved"
  | "interrupted"
  | "cancelling"
  | "done"
  | "blocked"
  | "failed";

export interface RunStatus {
  kind: RunStatusKind;
  /** `✓ ✕ ■ ! ?`, or the spinner's frame while running. */
  symbol: string;
  word: string;
  color: ThemeColor;
}

/**
 * The one table of run states: the footer indicator, the `o` view, `/orca
 * list`, `/orca status`, and the run-end notices all say a state with its
 * row. Green means done and nothing else; a running run is `accent`.
 */
const TABLE: Record<
  Exclude<RunStatusKind, "running">,
  Omit<RunStatus, "kind">
> = {
  "needs-input": { symbol: "!", word: "needs input", color: "warning" },
  unobserved: { symbol: "?", word: "unobserved", color: "warning" },
  interrupted: { symbol: "■", word: "interrupted", color: "warning" },
  cancelling: { symbol: "■", word: "cancelling", color: "warning" },
  done: { symbol: "✓", word: "done", color: "success" },
  blocked: { symbol: "✕", word: "blocked", color: "error" },
  failed: { symbol: "✕", word: "failed", color: "error" },
};

function kindOf(
  state: Pick<RunView, "status" | "cancellation" | "outcome">,
): RunStatusKind {
  const outcome = (state.outcome as { status?: string } | undefined)?.status;
  switch (state.status) {
    case "finished":
      return outcome === "complete" ||
        outcome === "completed" ||
        outcome === "succeeded"
        ? "done"
        : outcome === "blocked"
          ? "blocked"
          : "failed";
    case "awaiting-resolution":
      return "needs-input";
    case "running-recently-observed":
    case "owned-or-uncertain":
      // A cancellation speaks for an owned run until it drains; a run
      // nobody owns is interrupted, whatever was asked of it.
      if (
        state.cancellation === "cancelling" ||
        state.cancellation === "requested"
      )
        return "cancelling";
      return state.status === "owned-or-uncertain" ? "unobserved" : "running";
    default:
      return "interrupted";
  }
}

/** The table's row for `kind`; `frame` turns the running spinner. */
export function statusRow(kind: RunStatusKind, frame = 0): RunStatus {
  if (kind === "running")
    return {
      kind,
      symbol: SPINNER[frame % SPINNER.length] ?? "⠋",
      word: "running",
      color: "accent",
    };
  return { kind, ...TABLE[kind] };
}

/** `state`'s row of the table. */
export function runStatus(
  state: Pick<RunView, "status" | "cancellation" | "outcome">,
  frame = 0,
): RunStatus {
  return statusRow(kindOf(state), frame);
}

/** `✓ done`, `! needs input`, `⠋ running`. */
export function statusText(
  state: Pick<RunView, "status" | "cancellation" | "outcome">,
  frame = 0,
): string {
  const { symbol, word } = runStatus(state, frame);
  return `${symbol} ${word}`;
}

/**
 * The color the footer draws Orca's indicator in, read off its leading
 * symbol: the footer strips a status's own escapes, so the indicator gets
 * its row's color back through this.
 */
export function indicatorColor(text: string): ThemeColor | undefined {
  const symbol = [...text.trimStart()][0];
  if (symbol === undefined) return undefined;
  if (SPINNER.includes(symbol)) return statusRow("running").color;
  return Object.values(TABLE).find((row) => row.symbol === symbol)?.color;
}

/** The notice level a line announcing `status` takes: its glyph follows the color. */
export function noticeLevel(status: RunStatus): NoticeLevel {
  switch (status.color) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "error":
      return "error";
    default:
      return "info";
  }
}

const PHASES: Record<string, string> = {
  Preflight: "preflight",
  Specification: "spec",
  Planning: "plan",
  Implementation: "implement",
  Verification: "verify",
};

/**
 * A stored phase as every surface shows it: `spec`, `plan`, `implement`.
 * Display only; journals and run state keep the stored name.
 */
export function phaseName(phase: string): string {
  return PHASES[phase] ?? phase.toLowerCase();
}
