import type {
  EntryRenderer,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { EntryJoin } from "../../core/conversation/api.ts";
import {
  isNoticeData,
  type NoticeData,
  renderNotice,
} from "../../core/notice/api.ts";
import type { EntryFeed, EntryReader } from "../../core/shell/api.ts";
import { ORCA_DOCUMENT } from "./approval.ts";
import { OBJ_NOTICE, OBJECTIVE } from "./notice.ts";

/**
 * A build's finished phases in one row. Each is a notice of its own, an
 * entry that never changes; the phases that finished one after the other,
 * with nothing in the chat between them, are drawn as one row when the chat
 * is drawn: `P2–P10 done`, and opened, a line for each with its commit. The
 * first of them carries the row, which so grows where it stands, and the
 * others draw nothing. A phase that is blocked or set aside is another
 * notice, with its own line, and parts them.
 */

/** A notice that a phase is done (`objectiveLines.phaseDone`), and its id. */
const DONE = /^(P\d+) done · \S+ · /;

/** The phase a notice says is done, if it is that notice. */
function phaseDone(data: unknown): string | undefined {
  if (!isNoticeData(data) || data.level !== "success") return undefined;
  if (data.text.includes("\n")) return undefined;
  return DONE.exec(data.text)?.[1];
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

/** What a notice keeps of the phases it stands for, each as its own notice said it. */
interface PhasesData extends NoticeData {
  phases: string[];
}

/** The one notice of several finished phases: the lines of each are its detail. */
function phasesNotice(lines: readonly string[]): PhasesData {
  const ids = lines.flatMap((line) => DONE.exec(line)?.[1] ?? []);
  return {
    level: "success",
    text: `${ranges(ids)} done`,
    phases: [...lines],
  };
}

/** A notice as it is drawn: one of several phases says each only when opened. */
function drawn(data: NoticeData, expanded: boolean): NoticeData {
  const { phases } = data as Partial<PhasesData>;
  if (!Array.isArray(phases)) return data;
  return {
    level: data.level,
    text: expanded ? [data.text, ...phases].join("\n") : data.text,
  };
}

/** How a conversation outside Pi's chat joins them (`ConversationRenderers.joins`). */
export const PHASE_JOIN: EntryJoin = {
  joins: (data) => phaseDone(data) !== undefined,
  join: (data) => phasesNotice(data.map((each) => (each as NoticeData).text)),
};

interface Run {
  /** The entry that carries the row. */
  first: string;
  lines: string[];
}

/**
 * The finished phases of Pi's own chat by run, from the session's entries
 * (`followEntries`): what a notice's row asks as it is drawn.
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
      // Whatever the chat shows parts them; what only records a setting does not.
      if (
        entry.type === "message" ||
        entry.type === "custom_message" ||
        entry.type === "compaction" ||
        entry.type === "branch_summary"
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
    if (entry.customType !== OBJ_NOTICE || phaseDone(data) === undefined) {
      this.current = undefined;
      return;
    }
    this.current ??= { first: entry.id, lines: [] };
    this.current.lines.push(data.text);
    this.runs.set(entry.id, this.current);
  }

  /**
   * Where a notice of a finished phase stands: the lines of its run when it
   * carries the row, none when another does. Undefined for any other entry.
   */
  of(entryId: string): readonly string[] | undefined {
    this.feed?.sync();
    const run = this.runs.get(entryId);
    if (!run) return undefined;
    return run.first === entryId ? run.lines : [];
  }
}

/** The row of the first of a run, which says as many phases as are done by now. */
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
    const lines = this.rows.of(this.entryId) ?? [];
    const key = String(lines.length);
    if (this.kept?.key !== key)
      this.kept = {
        key,
        inner: renderNotice(
          this.theme,
          OBJECTIVE,
          lines.length > 1
            ? drawn(phasesNotice(lines), this.expanded)
            : this.data,
        ),
      };
    return this.kept.inner.render(width);
  }
}

/**
 * How an objective's notices draw. With `rows`, in Pi's own chat, a finished
 * phase that follows another draws nothing, not even the empty row above a
 * notice, and the first of them says them all.
 */
export const objectiveNotice =
  (rows?: PhaseRows): EntryRenderer<NoticeData> =>
  (entry, options, theme) => {
    if (!isNoticeData(entry.data)) return undefined;
    const lines = rows?.of(entry.id);
    if (lines === undefined)
      return renderNotice(
        theme,
        OBJECTIVE,
        drawn(entry.data, options.expanded),
      );
    if (lines.length === 0) return undefined;
    return new PhaseRow(
      theme,
      rows as PhaseRows,
      entry.id,
      entry.data,
      options.expanded,
    );
  };
