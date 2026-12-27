import {
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  keyText,
  type MarkdownTransformer,
  SkillInvocationMessageComponent,
  type Theme,
  truncateTail,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  ChatRow,
  drew,
  drewOf,
  type RowSource,
  type RowText,
} from "../notice/api.ts";
import { SKILL } from "../skills/api.ts";
import { Command, Message, USER } from "./message.ts";

/**
 * Pi's own components for what no extension may give a renderer for, drawn
 * in the grammar of the chat's rows: the user's messages, the commands they
 * run with `!`, a `/skill:name` block, and the summaries of a compaction and
 * of a branch that was left. Only their drawing is ours: what they hold, and
 * when it changes, stays Pi's.
 */

/** The key under which a prototype keeps Pi's own drawing, over a re-import too. */
const PIS = Symbol.for("orca.pi/pis-drawing");

/** What of a component is replaced, as Pi has it. */
type Pis = Pick<Component, "render" | "invalidate" | "handleMouse">;

/** The fields of a component that Pi keeps to itself, as far as they are what this module knows. */
type Fields = Record<string, unknown>;

/** How one of Pi's components draws here. */
interface Look {
  /**
   * What its drawing rests on beside the width, or undefined where the
   * component is not of the shape this module knows: Pi draws it then.
   */
  key(fields: Fields): readonly unknown[] | undefined;
  make(fields: Fields, theme: Theme): Component;
  /** A click opens and closes it. */
  opens?: boolean;
  /** Pi's marks for the shell, around a message. */
  marked?: boolean;
  /** The empty row Pi draws before it is the component's own. */
  apart?: boolean;
}

const record = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

/** `key` when every one of its first parts is of the type named with it. */
const shaped = (
  ...parts: readonly (readonly [unknown, string])[]
): readonly unknown[] | undefined =>
  parts.every(([value, type]) =>
    type === "array" ? Array.isArray(value) : typeof value === type,
  )
    ? parts.map(([value]) => value)
    : undefined;

/** What the extensions' transformers make of a text, as Pi applies them. */
const transformed =
  (fields: Fields, messageType: "user" | "custom" | "summary") =>
  (text: string, availableWidth: number): string => {
    let out = text;
    for (const transformer of fields.markdownTransformers as MarkdownTransformer[])
      try {
        const next = transformer(out, {
          messageType,
          isStreaming: false,
          availableWidth,
          messageId: fields.messageId,
          timestamp: fields.timestamp,
        } as Parameters<MarkdownTransformer>[1]);
        if (typeof next === "string") out = next;
      } catch {
        // As Pi: the others still have their turn.
      }
    return out;
  };

/** What a message of the user's says of how it was sent, before its text. */
type Aside = (text: string) => string | undefined;

/** A row that a text of Pi's hangs under once it is opened. */
const folded = (
  source: RowSource,
  type: "custom" | "summary",
  said: (fields: Fields) => { row: RowText; text: string } | undefined,
): Look => ({
  key: (fields) =>
    said(fields) &&
    shaped(
      [fields.expanded, "boolean"],
      [fields.paddingX, "number"],
      [fields.markdownTheme, "object"],
      [fields.markdownTransformers, "array"],
    ),
  make(fields, theme) {
    const { row, text } = said(fields) ?? { row: { text: "" }, text: "" };
    const opened = fields.expanded === true;
    return new ChatRow(
      theme,
      source,
      {
        row,
        opened,
        ...(opened
          ? {
              body: [
                new Markdown(
                  text,
                  0,
                  0,
                  fields.markdownTheme as MarkdownTheme,
                  undefined,
                  { transform: transformed(fields, type) },
                ),
              ],
            }
          : {}),
      },
      fields.paddingX as number,
    );
  },
  opens: true,
});

const PI: RowSource = { name: "Pi", color: "muted" };

const user = (aside: Aside): Look => ({
  key: ({ text, outputPad, markdownTheme, markdownTransformers }) =>
    shaped(
      [text, "string"],
      [outputPad, "number"],
      [markdownTheme, "object"],
      [markdownTransformers, "array"],
    ),
  make: (fields, theme) =>
    new Message(theme, {
      source: USER,
      text: fields.text as string,
      markdown: fields.markdownTheme as MarkdownTheme,
      pad: fields.outputPad as number,
      transform: transformed(fields, "user"),
      aside: aside(fields.text as string),
    }),
  marked: true,
});

const STATES = {
  running: "runs",
  complete: "done",
  error: "failed",
  cancelled: "cancelled",
} as const;

const command: Look = {
  key: (fields) =>
    Object.hasOwn(STATES, String(fields.status))
      ? shaped(
          [fields.command, "string"],
          [fields.outputPad, "number"],
          [fields.expanded, "boolean"],
          [fields.colorKey, "string"],
          [fields.outputLines, "array"],
          // Made anew with whatever Pi was told: it is what says that something changed.
          [record(record(fields.contentContainer).children)[0], "object"],
        )
      : undefined,
  make(fields, theme) {
    // The limits of what the model gets of it, as Pi's own drawing has them.
    const kept = truncateTail((fields.outputLines as string[]).join("\n"), {
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    });
    const state = STATES[fields.status as keyof typeof STATES];
    const cut = kept.truncated || record(fields.truncationResult).truncated;
    const { fullOutputPath: file, fullOutputError: why } = fields;
    return new Command(theme, {
      command: fields.command as string,
      output: kept.content ? kept.content.split("\n") : [],
      state,
      exitCode: fields.exitCode as number | undefined,
      cancel: keyText("app.interrupt"),
      untold: fields.colorKey === "dim",
      cut:
        cut && state !== "runs"
          ? `Only the end of the output is kept here. ${
              file
                ? `All of it is in ${file}`
                : why
                  ? `The rest could not be saved: ${why}`
                  : ""
            }`.trim()
          : undefined,
      opened: fields.expanded as boolean,
      pad: fields.outputPad as number,
    });
  },
  opens: true,
  apart: true,
};

const looks = (aside: Aside): readonly [{ prototype: object }, Look][] => [
  [UserMessageComponent, user(aside)],
  [BashExecutionComponent, command],
  [
    SkillInvocationMessageComponent,
    folded(SKILL, "custom", ({ skillBlock }) => {
      const { name, content } = record(skillBlock);
      return typeof name === "string" && typeof content === "string"
        ? { row: { text: `Loaded ${name}` }, text: content }
        : undefined;
    }),
  ],
  [
    CompactionSummaryMessageComponent,
    folded(PI, "summary", ({ message }) => {
      const { summary, tokensBefore: tokens } = record(message);
      return typeof summary === "string" && typeof tokens === "number"
        ? {
            row: { text: `Compacted from ${tokens.toLocaleString()} tokens` },
            text: summary,
          }
        : undefined;
    }),
  ],
  [
    BranchSummaryMessageComponent,
    folded(PI, "summary", ({ message }) => {
      const { summary } = record(message);
      return typeof summary === "string"
        ? { row: { text: "Summary of the branch you left" }, text: summary }
        : undefined;
    }),
  ],
];

/** The marks Pi puts around a message for the terminal, which reads them at the start of a row alone. */
const ZONE = ["\x1b]133;A\x07", "\x1b]133;B\x07\x1b]133;C\x07"] as const;
function zoned(lines: readonly string[]): string[] {
  const out = [...lines];
  const last = out.length - 1;
  // Of a single row the end is marked first, so that the start comes before it.
  if (last >= 0) out[last] = ZONE[1] + out[last];
  if (last >= 0) out[0] = ZONE[0] + out[0];
  return out;
}

interface Kept {
  key: readonly unknown[];
  drawn: Component;
  from?: readonly string[];
  lines?: string[];
}

function dress(proto: Pis, look: Look, theme: Theme): void {
  const holder = proto as Pis & { [PIS]?: Pis };
  if (!Object.hasOwn(holder, PIS))
    holder[PIS] = {
      render: proto.render,
      invalidate: proto.invalidate,
      ...(proto.handleMouse ? { handleMouse: proto.handleMouse } : {}),
    };
  const pis = holder[PIS] as Pis;
  /** What stands for each component that is drawn here. */
  const kept = new WeakMap<object, Kept>();

  function draw(self: object, width: number): string[] | undefined {
    const key = look.key(self as Fields);
    if (!key) return undefined;
    let one = kept.get(self);
    if (!one || one.key.some((part, index) => part !== key[index])) {
      one = { key, drawn: look.make(self as Fields, theme) };
      kept.set(self, one);
    }
    const from = one.drawn.render(width);
    if (one.from !== from || !one.lines) {
      one.from = from;
      const rows = look.marked ? zoned(from) : from;
      one.lines = look.apart && rows.length ? ["", ...rows] : [...rows];
    }
    drew(self, drewOf(one.drawn) ?? "apart");
    return one.lines;
  }

  proto.render = function (this: Component, width) {
    try {
      const lines = draw(this, width);
      if (lines) return lines;
    } catch {
      // Whatever Pi's component has become, it knows how to draw itself.
    }
    kept.delete(this);
    drew(this, "apart");
    return pis.render.call(this, width);
  };
  proto.invalidate = function (this: Component) {
    kept.delete(this);
    pis.invalidate.call(this);
  };
  if (!look.opens) return;
  proto.handleMouse = function (
    this: Component & {
      expanded?: boolean;
      setExpanded?(expanded: boolean): void;
    },
    event: TuiMouseEvent,
  ): TuiMouseEventResult | undefined {
    if (!kept.has(this)) return pis.handleMouse?.call(this, event);
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (look.apart && event.y === 0) return undefined;
    this.setExpanded?.(!this.expanded);
    return { handled: true };
  };
}

/**
 * Has Pi's components draw as rows of the chat, wherever they are drawn. Pi
 * offers no renderer for them, so the drawing of their prototypes is
 * replaced: once per process, each load of the extension putting its own in
 * the place of the one before. A component that is not of the shape known
 * here, or that this cannot draw, is drawn by Pi. `aside` says what is put
 * before a message of the user's, by its text.
 */
export function dressPi(theme: Theme, aside: Aside = () => undefined): void {
  for (const [{ prototype }, look] of looks(aside)) {
    const proto = prototype as Pis;
    if (typeof proto?.render === "function") dress(proto, look, theme);
  }
}
