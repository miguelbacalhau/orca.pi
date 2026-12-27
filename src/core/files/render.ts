import * as path from "node:path";
import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createWriteToolDefinition,
  renderDiff,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import { FileText, Lines, type RowSource } from "../notice/api.ts";
import {
  type Call,
  type CallGroup,
  type CallGroups,
  type CallRow,
  callRenderers,
  drawsAs,
  namedPath,
  type Renderers,
  shownPath,
  soFar,
  whyFailed,
} from "../shell/api.ts";
import { TOOL_COLOR } from "../theme/api.ts";

/** The voice of what the model writes, and that of each way it looks for something. */
const source = (name: string): RowSource => ({ name, color: TOOL_COLOR });
const WRITE = source("Write");

/** How many files a reply's row names before it counts the rest. */
const NAMED = 3;

const text = (value: unknown): string =>
  typeof value === "string"
    ? plainText(value).replace(/\s*\n\s*/g, " ")
    : typeof value === "number"
      ? String(value)
      : "";

/** The path a call of any of these tools is given; some models give it by its other name. */
const given = (args: unknown): unknown => {
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  return b ?? a;
};

const fileOf = ({ args, cwd }: Call): string => {
  const file = given(args);
  return typeof file === "string" ? shownPath(file, cwd) : "";
};

/** The end of a text that a transcript keeps only a part of (`capText` and `clipStrings` of `core/subagents`), whose lines are no count of anything. */
const CUT = /… \[truncated(?:, \d+ KB total)?\]$/;

/** `+3 −1`: the lines a diff of Pi's adds and removes. */
function changed(details: unknown): string[] {
  const { diff, every } = (details ?? {}) as {
    diff?: unknown;
    /** The change was made wherever its text was, and nobody said how often. */
    every?: unknown;
  };
  if (every === true) return ["every occurrence"];
  if (typeof diff !== "string" || CUT.test(diff)) return [];
  const starting = (sign: string) =>
    diff.split("\n").filter((line) => line.startsWith(sign)).length;
  return [`+${starting("+")} −${starting("-")}`];
}

/** The lines of a file that was written whole. */
function linesOf(content: unknown): string[] {
  if (typeof content !== "string" || CUT.test(content)) return [];
  const count =
    content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
  return [`${count} line${count === 1 ? "" : "s"}`];
}

const failure = (call: Call, opened: boolean): string[] =>
  call.state === "failed" && !opened ? whyFailed(call.result?.text ?? "") : [];

/** Whether a call of tool `name` writes a file, and so shares its reply's row. */
export const writesFile = (name: string): boolean =>
  name === "write" || name === "edit";

/** What is kept of a call that wrote: the file as it was given, by which its reply's are counted. */
export const writtenFile = (_details: unknown, args: unknown): string => {
  const file = given(args);
  return typeof file === "string" ? file : "";
};

/** The row of a reply that wrote more than once: its files, and never a sum of lines. */
function severalWritten(group: CallGroup, call: Call) {
  if (group.working)
    return { text: soFar(group.count, "changes", fileOf(call)) };
  /** Each file once, however it was spelled, under the name of its first. */
  const named = new Map<string, string>();
  for (const file of group.notes ?? []) {
    if (!file) continue;
    const key = namedPath(file, call.cwd);
    if (!named.has(key)) named.set(key, shownPath(file, call.cwd));
  }
  const files = [...named.values()];
  const failed = group.failed ? [`${group.failed} failed`] : [];
  const came = group.count - group.failed - (group.missing ?? 0);
  const [only] = files;
  if (only === undefined)
    return group.failed === group.count
      ? { text: `${group.count} changes failed` }
      : { text: `${group.count} changes`, details: failed };
  if (files.length === 1)
    return {
      text: only,
      file: true,
      details: [
        ...(came ? [came === 1 ? "1 change" : `${came} changes`] : []),
        ...failed,
      ],
    };
  const names = files.slice(0, NAMED).map((file) => path.basename(file));
  const more = files.length - names.length;
  return {
    text: `${files.length} files`,
    details: [
      ...failed,
      [...names, ...(more ? [`${more} more`] : [])].join(", "),
    ],
  };
}

/** What a tool said when it failed, whole. */
const said = (call: Call, theme: Theme): Component =>
  new Lines(
    plainText(call.result?.text ?? "")
      .split("\n")
      .map((line) => theme.fg("error", line)),
  );

/** What Pi's `edit` keeps of its row: the change it expects of a call that has not ended. */
interface EditState {
  callComponent?: { preview?: { diff?: unknown; error?: unknown } };
}

const edit = (base: Renderers): CallRow => ({
  tool: "edit",
  source: WRITE,
  one: (call, opened) => ({
    text: fileOf(call),
    file: true,
    details: [
      ...failure(call, opened),
      ...(call.state === "came" ? changed(call.result?.details) : []),
    ],
  }),
  several: severalWritten,
  // Pi's own works the expected change out while the call waits, and asks for
  // a new drawing once it has it.
  call(args, theme, context, call) {
    base.renderCall?.(args, theme, context);
    if (call.state === "came" || call.state === "failed") return undefined;
    const { diff, error } =
      (context.state as EditState | undefined)?.callComponent?.preview ?? {};
    if (typeof diff === "string") return () => diffOf(diff, args);
    return typeof error === "string"
      ? new Lines([theme.fg("error", plainText(error))])
      : undefined;
  },
  result(result, options, theme, context, call) {
    base.renderResult?.(result, options, theme, context);
    if (call.state === "failed") return said(call, theme);
    const diff = (call.result?.details as { diff?: unknown } | undefined)?.diff;
    if (call.state !== "came" || typeof diff !== "string") return undefined;
    return () => diffOf(diff, context.args);
  },
});

function diffOf(diff: string, args: unknown): Component {
  const file = given(args);
  return new Lines(
    renderDiff(diff, typeof file === "string" ? { filePath: file } : {}).split(
      "\n",
    ),
  );
}

/** Pi's drawing of a file that is written, kept as more of it comes, which it colors only from there on. */
const written = new WeakMap<Call, Component | undefined>();

const write = (base: Renderers): CallRow => ({
  tool: "write",
  source: WRITE,
  one: (call, opened) => ({
    text: fileOf(call),
    file: true,
    details: [
      ...failure(call, opened),
      ...(call.state === "came" ? linesOf(call.args.content) : []),
    ],
  }),
  several: severalWritten,
  call: (args, theme, context, call) => () => {
    const shown = base.renderCall?.(args, theme, {
      ...context,
      expanded: true,
      lastComponent: written.get(call),
    });
    written.set(call, shown);
    return shown && new FileText(shown);
  },
  result: (_result, _options, theme, _context, call) =>
    call.state === "failed" ? said(call, theme) : undefined,
});

/** A tool that looks for something, whose row says for what and where. */
const looks = (
  tool: string,
  label: string,
  one: (call: Call) => { text: string; details?: string[]; file?: boolean },
) => {
  const from = source(label);
  return (base: Renderers): CallRow => ({
    tool,
    source: from,
    one(call, opened) {
      const { text: what, details = [], file } = one(call);
      const limit = call.args.limit;
      return {
        text: what,
        ...(file ? { file } : {}),
        details: [
          ...details,
          ...failure(call, opened),
          ...(opened && limit ? [`at most ${text(limit)}`] : []),
        ],
      };
    },
    result: (result, options, theme, context, call) =>
      call.state === "failed"
        ? said(call, theme)
        : () => base.renderResult?.(result, options, theme, context),
  });
};

const where = (call: Call): string => fileOf(call) || ".";

const ROWS: Record<
  string,
  {
    row(base: Renderers): CallRow;
    shares?: boolean;
    /** Pi's own renderers of the tool. */
    pis(): Renderers;
  }
> = {
  write: {
    row: write,
    shares: true,
    pis: () => createWriteToolDefinition("/"),
  },
  edit: { row: edit, shares: true, pis: () => createEditToolDefinition("/") },
  find: {
    row: looks("find", "Find", (call) => ({
      text: `${text(call.args.pattern)} in ${where(call)}`,
    })),
    pis: () => createFindToolDefinition("/"),
  },
  grep: {
    row: looks("grep", "Grep", (call) => ({
      text: `/${text(call.args.pattern)}/ in ${where(call)}`,
      details: call.args.glob ? [text(call.args.glob)] : [],
    })),
    pis: () => createGrepToolDefinition("/"),
  },
  ls: {
    row: looks("ls", "List", (call) => ({ text: where(call), file: true })),
    pis: () => createLsToolDefinition("/"),
  },
};

/** Pi's renderers of the tools that were asked for. */
const pis = new Map<string, Renderers>();

/**
 * How Pi's tools that write and look for files draw, in the chat's one
 * grammar: the writes and edits of a reply as one row, which `groups` says,
 * and a search as one each. Opened, a call has under it what Pi shows of it.
 * Another tool, and one of these names whose drawing is another extension's,
 * keeps its own look.
 */
export function fileRenderers<R extends Renderers>(
  name: string,
  base: R,
  groups?: CallGroups,
): R {
  const rows = Object.hasOwn(ROWS, name) ? ROWS[name] : undefined;
  if (!rows) return base;
  const own = pis.get(name) ?? rows.pis();
  pis.set(name, own);
  if (!drawsAs(base, own)) return base;
  return {
    ...base,
    ...callRenderers(rows.row(base), rows.shares ? groups : undefined),
  };
}
