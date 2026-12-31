import type {
  EntryRenderer,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { EntryJoin } from "../../core/conversation/api.ts";
import {
  drew,
  drewOf,
  isNoticeData,
  type NoticeData,
  renderNotice,
} from "../../core/notice/api.ts";
import type { EntryFeed, EntryReader } from "../../core/shell/api.ts";
import { ORCA_DOCUMENT } from "./approval.ts";
import { OBJ_NOTICE, OBJECTIVE, type ObjectiveNotice } from "./notice.ts";

/**
 * A build's finished phases and its decisions in one row. Each is a notice of
 * its own, an entry that never changes; those that follow one another while
 * nothing is put before the user are drawn as one row when the chat is drawn:
 * `P2–P10 done · 3 decided`, and opened, a line for each phase with its commit
 * and each decision whole. The first of them carries the row, which so grows
 * where it stands, and the others draw nothing.
 *
 * What the model does by itself lies between them and parts nothing: a build
 * has its conversation decide in turns of its own, whose rows come under the
 * row that grows. A message of the user's or one of ours that is shown, a plan
 * or any other notice parts them: a phase that is blocked or set aside, with
 * its own line, and the build's end.
 */

/** A notice that a phase is done (`objectiveLines.phaseDone`), and its id. */
const DONE = /^(P\d+ done) · \S+ · /;

/** The phase a notice says is done, if it is that notice. */
function phaseDone(data: NoticeData): string | undefined {
  if (data.level !== "success" || data.text.includes("\n")) return undefined;
  return DONE.exec(data.text)?.[1]?.split(" ")[0];
}

/** Whether a notice tells a decision of a build (`ObjectiveNotice.decision`). */
const decided = (data: NoticeData): boolean =>
  typeof (data as ObjectiveNotice).decision === "string";

/** Whether an entry's data is a part of a build's row. */
function isPart(data: unknown): data is NoticeData {
  return isNoticeData(data) && (decided(data) || phaseDone(data) !== undefined);
}

/** `P2, P3, P4, P7` as `P2–P4, P7`. */
function ranges(ids: readonly string[]): string {
  const out: string[] = [];
  let from: number | undefined;
  let to = 0;
  const close = () => {
    if (from === undefined) return;
    out.push(from === to ? `P${from}` : `P${from}–P${to}`);
    from = undefined;
  };
  for (const id of ids) {
    const n = Number(id.slice(1));
    if (from !== undefined && n === to + 1) to = n;
    else {
      close();
      from = to = n;
    }
  }
  close();
  return out.join(", ");
}

/** What a notice keeps of those it stands for, each as its own notice said it. */
interface RunData extends NoticeData {
  said: string[];
}

/**
 * The one notice of a run: how many phases are done and how much was decided,
 * and what each said as its detail.
 */
function runNotice(all: readonly NoticeData[]): RunData {
  const replaced = all.map((part) => (part as ObjectiveNotice).replaces);
  const parts = all.filter((part) => {
    const { decision } = part as ObjectiveNotice;
    return decision === undefined || !replaced.includes(decision);
  });
  const ids = parts.flatMap((part) =>
    decided(part) ? [] : (phaseDone(part) ?? []),
  );
  const decisions = parts.filter(decided).length;
  return {
    level: ids.length ? "success" : "info",
    text: [
      ...(ids.length ? [`${ranges(ids)} done`] : []),
      ...(decisions ? [`${decisions} decided`] : []),
    ].join(" · "),
    said: parts.map((part) => part.text),
  };
}

/**
 * A notice as it is drawn. A run says each of its parts only when opened, and
 * so does a decision that stands alone; a phase that does is its own line,
 * which has its commit only when opened.
 */
function drawn(data: NoticeData, expanded: boolean): NoticeData {
  const run = Array.isArray((data as Partial<RunData>).said)
    ? (data as RunData)
    : decided(data)
      ? runNotice([data])
      : undefined;
  if (run)
    return {
      level: run.level,
      text: expanded ? [run.text, ...run.said].join("\n") : run.text,
    };
  return expanded || phaseDone(data) === undefined
    ? data
    : { ...data, text: data.text.replace(DONE, "$1 · ") };
}

/** How a conversation outside Pi's chat joins them (`ConversationRenderers.joins`). */
export const PHASE_JOIN: EntryJoin = {
  joins: isPart,
  join: (data) => runNotice(data as NoticeData[]),
  across: true,
};

/** The messages that part no run: the model's own, and what Pi draws nothing for. */
const HIDDEN_ROLES: ReadonlySet<string> = new Set([
  "assistant",
  "toolResult",
  "system",
]);

interface Run {
  /** The entry that carries the row. */
  first: string;
  parts: NoticeData[];
}

/**
 * The runs of Pi's own chat, from the session's entries (`followEntries`):
 * what a notice's row asks as it is drawn.
 */
export class PhaseRows implements EntryReader {
  private readonly runs = new Map<string, Run>();
  private current: Run | undefined;
  /** Where the entries come from; asked before each answer. */
  feed: Pick<EntryFeed, "sync"> | undefined;

  restart(entries: readonly SessionEntry[]): void {
    this.runs.clear();
    this.current = undefined;
    for (const entry of entries) this.next(entry);
  }

  next(entry: SessionEntry): void {
    if (entry.type !== "custom") {
      // What is put before the user parts them: not what the model does by
      // itself, nor a message that is not shown (Pi draws none for the system
      // prompt), nor what records a setting.
      if (
        entry.type === "message"
          ? !HIDDEN_ROLES.has(entry.message.role)
          : entry.type === "custom_message"
            ? entry.display
            : entry.type === "compaction" || entry.type === "branch_summary"
      )
        this.current = undefined;
      return;
    }
    const { data } = entry;
    // An entry that is neither a notice nor a document is a record, which
    // nothing draws.
    if (!isNoticeData(data)) {
      if (entry.customType === ORCA_DOCUMENT) this.current = undefined;
      return;
    }
    if (entry.customType !== OBJ_NOTICE || !isPart(data)) {
      this.current = undefined;
      return;
    }
    this.current ??= { first: entry.id, parts: [] };
    this.current.parts.push(data);
    this.runs.set(entry.id, this.current);
  }

  /**
   * Where a notice of a run stands: the parts of its run when it carries the
   * row, none when another does. Undefined for any other entry.
   */
  of(entryId: string): readonly NoticeData[] | undefined {
    this.feed?.sync();
    const run = this.runs.get(entryId);
    if (!run) return undefined;
    return run.first === entryId ? run.parts : [];
  }
}

/** The row of the first of a run, which says as much as is done and decided by now. */
class PhaseRow implements Component {
  private kept: { key: string; inner: Component } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly rows: PhaseRows,
    private readonly entryId: string,
    private readonly data: NoticeData,
    private readonly expanded: boolean,
  ) {}

  invalidate(): void {
    this.kept?.inner.invalidate();
  }

  render(width: number): readonly string[] {
    const parts = this.rows.of(this.entryId) ?? [];
    const key = String(parts.length);
    if (this.kept?.key !== key)
      this.kept = {
        key,
        inner: renderNotice(
          this.theme,
          OBJECTIVE,
          drawn(parts.length > 1 ? runNotice(parts) : this.data, this.expanded),
          this.expanded,
        ),
      };
    const rows = this.kept.inner.render(width);
    drew(this, drewOf(this.kept.inner) ?? "apart");
    return rows;
  }
}

/**
 * How an objective's notices draw. With `rows`, in Pi's own chat, a part of a
 * run that follows another draws nothing, not even the empty row above a
 * notice, and the first of them says them all.
 */
export const objectiveNotice =
  (rows?: PhaseRows): EntryRenderer<NoticeData> =>
  (entry, options, theme) => {
    if (!isNoticeData(entry.data)) return undefined;
    const parts = rows?.of(entry.id);
    if (parts === undefined)
      return renderNotice(
        theme,
        OBJECTIVE,
        drawn(entry.data, options.expanded),
        options.expanded,
      );
    if (parts.length === 0) return undefined;
    return new PhaseRow(
      theme,
      rows as PhaseRows,
      entry.id,
      entry.data,
      options.expanded,
    );
  };
