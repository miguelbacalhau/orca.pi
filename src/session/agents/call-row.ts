/**
 * The row of a tool that runs one agent and holds its turn for the answer:
 * what the agent is on, what it does now or how it ended, and once it is
 * opened the start of its task and of its answer.
 */
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { plainText, wordsCapped } from "../../core/layout/api.ts";
import { ChatRow, Lines, type RowSource } from "../../core/notice/api.ts";
import { type Call, callRenderers } from "../../core/shell/api.ts";
import { AGENT_COLOR } from "../../core/theme/api.ts";
import { elapsed } from "./notice.ts";

/** The most characters of a title, whoever wrote it, and of what an agent does now. */
const TITLE_SHOWN = 80;
const ACTIVITY_SHOWN = 80;
/** The most characters of why a call failed. */
const REASON_SHOWN = 160;

/** How much of a task and of an answer an opened row shows. */
const TASK = { lines: 4, characters: 400 };
const ANSWER = { lines: 12, characters: 1200 };

/** What a call's own row is titled: the model gives it, for the user alone. */
export const titleParameter = Type.String({
  description:
    "What the agent is to do, in a few words for the user, who reads it in the chat in place of the task: `Second look at how replies are grouped`. No more than 60 characters, and no full stop.",
});

const flat = (text: unknown): string =>
  typeof text === "string" ? plainText(text).replace(/\s+/g, " ").trim() : "";

/** The title of a call: the one it was given, or for an older call the first words of its task. */
function titleOf(title: unknown, task: string): string {
  const [first = ""] = plainText(task).trim().split("\n");
  return wordsCapped(flat(title) || flat(first), TITLE_SHOWN);
}

/**
 * The start of `text`, and how much more there is: the lines that are left
 * out, or the words of the one that was cut.
 */
function startOf(
  text: string,
  most: { lines: number; characters: number },
  theme: Theme,
): string[] {
  const lines = plainText(text).replace(/\t/g, "  ").trim().split("\n");
  const shown: string[] = [];
  let room = most.characters;
  for (const line of lines) {
    if (shown.length === most.lines || room <= 0) break;
    shown.push(wordsCapped(line, room));
    room -= line.length;
  }
  const muted = (more: number, what: string) =>
    more > 0
      ? theme.fg("muted", ` … ${more} more ${what}${more === 1 ? "" : "s"}`)
      : "";
  const left = lines.slice(shown.length).filter((line) => line.trim()).length;
  const at = shown.length - 1;
  const [last = "", whole = ""] = [shown[at], lines[at]];
  const words = (of: string) => of.split(/\s+/).filter(Boolean).length;
  const cut = last === whole ? 0 : words(whole) - words(last.replace(/…$/, ""));
  const bare = cut ? last.replace(/…$/, "") : last;
  return shown.map(
    (line, index) =>
      theme.fg("text", index === at ? bare : line) +
      (index === at ? muted(left, "line") || muted(cut, "word") : ""),
  );
}

/** How a call ended, or what it has come to. */
export interface Ending {
  /** Why no answer came, for the user. */
  failed?: string;
  /** `failed` was written for the user, who is told all of its line. */
  spoken?: boolean;
  /** What the user is told of a failure once the row is opened. */
  more?: string;
  /** What the user is to do about it: said closed too, however long the reason is. */
  remedy?: string;
  /** What it runs on, in a word and in full; `asked` when nothing says that it did. */
  model?: string;
  runs?: string;
  /** What the agent does now. */
  activity?: string;
  /** What came of it beside the answer: how many links it has. */
  outcome?: string;
  answer?: string;
}

/** What tells the calls of one such tool from another's. */
export interface AgentRow {
  tool: string;
  /** The row's label. */
  name: string;
  /** The task the model gave, from the call's arguments. */
  task(args: Record<string, unknown>): unknown;
  /** What the call's result says, by its details and its text. */
  ending(call: Call): Ending;
}

/**
 * Why a call failed, without the subject and the full stop of a sentence: the
 * row has said whose it is. Of words for the model the first sentence, since
 * what follows is what it is to do; `whole` where they are for the user.
 */
export function spokenReason(said: string, whole = false): string {
  const [first = ""] = plainText(said).trim().split("\n");
  const [sentence = ""] = whole ? [first] : first.split(/(?<=\.)\s+(?=[A-Z])/);
  return wordsCapped(
    flat(sentence)
      .replace(/^(?:The (?:agent|call)|Web research) (?:failed: |was )/, "")
      .replace(/[.:]$/, ""),
    REASON_SHOWN,
  );
}

/** What a reader is to do about a failure: what it says itself, or about a harness that nobody is signed in to: its own words name a command that in Pi is another one. */
function remedyOf({ failed = "", more = "", remedy }: Ending): string {
  if (remedy) return remedy.replace(/\.$/, "");
  const signIn = "run `claude` in a terminal";
  return more.includes(signIn) &&
    /\b(?:log|sign)(?:ged|ned)?[ -]?in\b|\/login\b/i.test(
      failed.split("\n")[0] ?? "",
    )
    ? `to sign in, ${signIn}`
    : "";
}

/**
 * The row of an answer that came in a message of its own, after its call:
 * as its call's row, with the start of the answer once it is opened.
 */
export function answerRow(
  name: string,
  { title, tookMs, ...end }: Ending & { title: string; tookMs?: number },
  theme: Theme,
  opened: boolean,
  pad?: number,
): ChatRow {
  const reason = spokenReason(end.failed ?? "", true);
  const under = (end.failed ? end.more : end.answer) ?? "";
  return new ChatRow(
    theme,
    { name, color: AGENT_COLOR },
    {
      row: {
        text: titleOf(title, "") || "A task",
        ...(end.failed ? { mark: "failed" as const } : {}),
        details: [
          reason,
          flat(end.outcome),
          flat(opened ? (end.runs ?? end.model) : end.model),
          tookMs === undefined ? "" : elapsed(tookMs),
        ].filter(Boolean),
      },
      opened,
      body:
        opened && under.trim()
          ? [new Lines(startOf(under, ANSWER, theme))]
          : [],
    },
    pad,
  );
}

/** How the calls of such a tool draw. Everything from outside is drawn as plain text. */
export function agentRow(
  row: AgentRow,
): Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult"> {
  const source: RowSource = { name: row.name, color: AGENT_COLOR };
  const taskOf = (call: Call): string => {
    const task = row.task(call.args);
    return typeof task === "string" ? task : "";
  };
  return callRenderers({
    tool: row.tool,
    source,
    one(call, opened) {
      const end = row.ending(call);
      // Only an older call has none, and it was given whole once it has its
      // answer: of any other the title may be what is missing.
      const title = titleOf(
        call.args.title,
        call.state === "came" ? taskOf(call) : "",
      );
      const ran = flat(opened ? (end.runs ?? end.model) : end.model);
      return {
        text:
          title ||
          { runs: "Starting", came: "A task" }[call.state as string] ||
          "",
        details: [
          {
            runs:
              wordsCapped(flat(end.activity), ACTIVITY_SHOWN) ||
              (title && "Starting"),
            came: flat(end.outcome),
            // Opened, what was said is under it, and not said twice.
            failed:
              opened && end.more === end.failed
                ? ""
                : spokenReason(end.failed ?? "", end.spoken) || "it failed",
            lost: "",
          }[call.state],
          ran && call.state === "failed" && opened ? `asked for ${ran}` : ran,
          call.durationMs === undefined ? "" : elapsed(call.durationMs),
          call.state === "failed" && !opened ? remedyOf(end) : "",
        ],
      };
    },
    parted: true,
    call: (_args, theme, _context, call) => () =>
      new Lines(startOf(taskOf(call), TASK, theme)),
    result: (_result, _options, theme, _context, call) => () => {
      const { answer, failed = "", more } = row.ending(call);
      // Of a reason that the heading has only a part of, all is here.
      const whole = failed.length > REASON_SHOWN ? failed : undefined;
      const failing = call.state === "failed";
      const said = failing
        ? more?.includes(failed)
          ? more
          : [whole, more].filter(Boolean).join("\n")
        : call.state === "came"
          ? answer
          : "";
      if (!said?.trim()) return undefined;
      // A failure ends in what to do about it: bounded where it is kept, and here whole.
      return new Lines(
        failing
          ? plainText(said).replace(/\t/g, "  ").trim().split("\n")
          : startOf(said, ANSWER, theme),
      );
    },
  });
}
