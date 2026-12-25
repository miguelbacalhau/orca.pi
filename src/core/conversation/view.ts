import {
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  keyHint,
  keyText,
  parseSkillBlock,
  SkillInvocationMessageComponent,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { fill, shape } from "../layout/api.ts";
import { clipRows, errorMessage } from "../notice/api.ts";
import { createTranscriptView } from "../subagents/api.ts";
import { type Conversation, type Item, type OwnItem, TURNS } from "./model.ts";
import type { ConversationRenderers } from "./renderers.ts";
import { clean } from "./retain.ts";

/**
 * A conversation drawn as Pi's chat draws its own: Pi's components for what
 * Pi writes, `renderers` for what extensions do, and below them, where Pi has
 * its dock, the queued messages and a row that says what the session does and
 * which model it runs. The rows of the conversation scroll; the dock stays.
 */
export interface ConversationView {
  /** Exactly `height` rows, none wider than `width`. */
  render(width: number, height: number, theme: Theme): string[];
  /** Scrolls by `rows`, negative up; past the bottom follows again. */
  scrollBy(rows: number): void;
  toStart(): void;
  /** Goes to the end, and stays there as more comes. */
  follow(): void;
  /** False once scrolled up: then what is on screen stays in its place. */
  readonly following: boolean;
  /** Whether the frame last drawn had a row of `item` of the conversation. */
  drew(item: Pick<Item, "id">): boolean;
  setToolsExpanded(expanded: boolean): void;
  setHideThinking(hide: boolean): void;
  /** Lets go of every row. The conversation goes on without it. */
  dispose(): void;
}

export interface ConversationViewOptions {
  /** Asks for a frame. The conversation's `onChange` asks on its own. */
  requestRender(): void;
  renderers?: ConversationRenderers;
  toolsExpanded?: boolean;
  /** Pi's settings `hideThinkingBlock` and `outputPad`. Default: false and 1, as Pi's. */
  hideThinking?: boolean;
  outputPad?: number;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPIN_MS = 80;
/** Queued messages shown; the others are counted. */
const QUEUED = 5;

/** `text` as part of one row. */
const flat = (text: string) => text.replace(/\s+/g, " ");

export function createConversationView(
  conversation: Conversation,
  options: ConversationViewOptions,
): ConversationView {
  const { renderers, outputPad = 1 } = options;
  let hideThinking = options.hideThinking ?? false;
  let spin: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  /** The entries that draw nothing, since another is drawn for them too. */
  const hidden = new WeakSet<Item>();
  /** What stands in an entry's place in the list that is drawn, and for which run. */
  const stand = new WeakMap<Item, { of: string; item: Item }>();
  let arranged: { from: readonly Item[]; items: readonly Item[] } | undefined;
  /**
   * The conversation's items, with entries that join (`EntryJoin`) as one:
   * the first of a run is drawn for all of them, the others stay in their
   * place and draw nothing, so nobody who reads there is moved. Made anew
   * only when the conversation was arranged anew.
   */
  function joined(): readonly Item[] {
    const from = conversation.items;
    const joins = renderers?.joins;
    if (!joins?.size) return from;
    if (arranged?.from === from) return arranged.items;
    const items = [...from];
    let run: { type: string; at: number[] } | undefined;
    const close = () => {
      const { type, at } = run ?? { type: "", at: [] };
      run = undefined;
      const join = joins.get(type);
      if (!join || at.length < 2) return;
      const entries = at.flatMap((index) => {
        const item = from[index];
        return item?.kind === "own" && item.shown.type === "entry"
          ? [{ index, item, entry: item.shown.entry }]
          : [];
      });
      const of = entries.map(({ item }) => item.id).join();
      entries.forEach(({ index, item, entry }, nth) => {
        const known = stand.get(item);
        if (known?.of === `${nth} ${of}`) {
          items[index] = known.item;
          return;
        }
        const made: Item =
          nth === 0
            ? {
                ...item,
                shown: {
                  type: "entry",
                  entry: {
                    ...entry,
                    data: join.join(entries.map((each) => each.entry.data)),
                  },
                },
              }
            : { ...item };
        if (nth > 0) hidden.add(made);
        stand.set(item, { of: `${nth} ${of}`, item: made });
        items[index] = made;
      });
    };
    from.forEach((item, index) => {
      const entry =
        item.kind === "own" && item.shown.type === "entry"
          ? item.shown.entry
          : undefined;
      // An entry nothing draws parts no run.
      if (entry && !renderers?.entries.has(entry.customType)) return;
      const type = entry?.customType;
      if (type !== undefined && joins.get(type)?.joins(entry?.data)) {
        if (run && run.type !== type) close();
        run ??= { type, at: [] };
        run.at.push(index);
      } else if (
        !run ||
        !joins.get(run.type)?.across ||
        !(
          item.kind === "assistant" ||
          item.kind === "tool" ||
          (item.kind === "own" && item.shown.type === "turn")
        )
      )
        close();
    });
    close();
    arranged = { from, items };
    return items;
  }

  /** What Pi's chat puts in its column for `item`. */
  function draw(
    item: OwnItem,
    expanded: boolean,
    theme: Theme,
  ): Component | undefined {
    if (hidden.has(item)) return undefined;
    const { shown } = item;
    const markdown = getMarkdownTheme();
    const spaced = (...parts: Component[]) => {
      const box = new Container();
      for (const part of parts) {
        box.addChild(new Spacer(1));
        box.addChild(part);
      }
      return box;
    };
    const opened = <C extends { setExpanded(expanded: boolean): void }>(
      component: C,
    ): C => {
      component.setExpanded(expanded);
      return component;
    };
    switch (shown.type) {
      case "user": {
        const skill = parseSkillBlock(shown.text);
        if (!skill)
          return spaced(
            new UserMessageComponent(
              shown.text,
              markdown,
              outputPad,
              renderers?.user,
            ),
          );
        const block = opened(
          new SkillInvocationMessageComponent(skill, markdown, outputPad),
        );
        return skill.userMessage
          ? spaced(
              block,
              new UserMessageComponent(
                skill.userMessage,
                markdown,
                outputPad,
                renderers?.user,
              ),
            )
          : spaced(block);
      }
      case "custom":
        return opened(
          new CustomMessageComponent(
            shown.message,
            renderers?.messages.get(shown.message.customType),
            markdown,
            outputPad,
          ),
        );
      case "entry": {
        const { entry } = shown;
        const render = renderers?.entries.get(entry.customType);
        if (!render) return undefined;
        try {
          const component = render(
            entry,
            { expanded, keyText, keyHint },
            theme,
          );
          return component && spaced(component);
        } catch (error) {
          const why = `[${entry.customType}] renderer failed: ${clean(errorMessage(error))}`;
          return spaced(new Text(theme.fg("error", why), outputPad, 0));
        }
      }
      case "bash": {
        const component = new BashExecutionComponent(
          shown.command,
          { requestRender() {} } as unknown as TUI,
          shown.excluded,
          outputPad,
        );
        if (shown.output) component.appendOutput(shown.output);
        // Also ends the timer its spinner started with.
        component.setComplete(
          shown.exitCode,
          shown.cancelled,
          shown.truncated
            ? ({ truncated: true } as Parameters<
                BashExecutionComponent["setComplete"]
              >[2])
            : undefined,
          shown.fullOutputPath,
        );
        return opened(component);
      }
      case "compaction":
        return spaced(
          opened(
            new CompactionSummaryMessageComponent(
              {
                role: "compactionSummary",
                summary: shown.summary,
                tokensBefore: shown.tokensBefore,
                timestamp: 0,
              },
              markdown,
              outputPad,
            ),
          ),
        );
      case "branch":
        return spaced(
          opened(
            new BranchSummaryMessageComponent(
              {
                role: "branchSummary",
                summary: shown.summary,
                fromId: "",
                timestamp: 0,
              },
              markdown,
              outputPad,
            ),
          ),
        );
      case "turn":
        return undefined;
      case "note": {
        const [color, lead] = (
          {
            info: ["dim", ""],
            warning: ["warning", "Warning: "],
            error: ["error", "Error: "],
          } as const
        )[shown.level];
        return spaced(new Text(theme.fg(color, lead + shown.text), 1, 0));
      }
    }
  }

  const transcript = createTranscriptView<OwnItem>(
    {
      cwd: conversation.cwd,
      transcript: {
        get entries() {
          return joined();
        },
      },
    },
    {
      requestRender: options.requestRender,
      toolsExpanded: options.toolsExpanded ?? false,
      hideThinking,
      outputPad,
      chat: true,
      turn: ({ shown }) => TURNS.has(shown.type),
      // Not while it compacts or waits to retry: then no reply goes on.
      replying: () => conversation.activity?.kind === "working",
      tool: (name) =>
        renderers && Object.hasOwn(renderers.tools, name)
          ? renderers.tools[name]
          : undefined,
      draw,
    },
  );

  /** What the session does, with a spinner that asks for its next frame. */
  function activity(theme: Theme): string {
    const now = conversation.activity;
    if (!now) return "";
    spin ??= setTimeout(() => {
      spin = undefined;
      options.requestRender();
    }, SPIN_MS);
    spin.unref();
    const at = Date.now();
    const glyph = SPINNER[Math.floor(at / SPIN_MS) % SPINNER.length] ?? "";
    const text =
      now.kind === "retrying"
        ? `Retrying (${now.attempt}/${now.of}) in ${Math.max(0, Math.ceil((now.until - at) / 1000))}s`
        : now.kind === "compacting"
          ? "Compacting context"
          : // Hidden thinking leaves nothing above: the current thought is here.
            hideThinking && now.thought !== undefined
            ? now.thought
            : `Working${now.doing === undefined ? "" : ` · ${flat(now.doing)}`}`;
    return `${theme.fg(now.kind === "retrying" ? "warning" : "accent", glyph)} ${theme.fg("muted", text)}`;
  }

  function facts(theme: Theme): string {
    const { model, thinking, context } = conversation.facts ?? {};
    const percent = context?.percent;
    return [
      context &&
        theme.fg(
          percent != null && percent > 90
            ? "error"
            : percent != null && percent > 70
              ? "warning"
              : "muted",
          percent == null ? "?%" : `${percent.toFixed(1)}%`,
        ),
      model && theme.fg("accent", flat(clean(model))),
      thinking && theme.fg("muted", flat(clean(thinking))),
    ]
      .filter(Boolean)
      .join(theme.fg("dim", " · "));
  }

  /** The rows below the conversation, the last of them always there. */
  function dock(width: number, theme: Theme): string[] {
    const { queue, facts: { pending = 0 } = {} } = conversation;
    const queued = [
      ...(queue?.steering ?? []).map((text) => `Steering: ${text}`),
      ...(queue?.followUp ?? []).map((text) => `Follow-up: ${text}`),
    ];
    const rows = queued.slice(0, QUEUED);
    if (!queue && pending > 0) rows.push(`${pending} queued`);
    if (queued.length > QUEUED)
      rows.push(`… ${queued.length - QUEUED} more queued`);
    // The first line of each, as Pi shows them.
    const lines = rows.map((row) =>
      truncateToWidth(
        theme.fg("dim", ` ${flat(row.split("\n", 1)[0] ?? "")}`),
        width,
      ),
    );
    if (conversation.problem !== undefined)
      lines.push(
        truncateToWidth(
          theme.fg(
            "error",
            ` The conversation cannot be read: ${flat(conversation.problem)}`,
          ),
          width,
        ),
      );
    const right = facts(theme);
    const room = width - 2 - (right ? visibleWidth(right) + 2 : 0);
    // The narrower it is, the less it says of the model.
    const left = truncateToWidth(
      activity(theme),
      Math.max(0, room >= 12 ? room : width),
    );
    const gap = width - 2 - visibleWidth(left) - visibleWidth(right);
    lines.push(
      "",
      right && gap >= 0 ? ` ${left}${" ".repeat(gap)}${right}` : ` ${left}`,
    );
    return clipRows(lines, width);
  }

  return {
    render(outerWidth, outerHeight, theme) {
      const [width, height] = shape(outerWidth, outerHeight);
      if (disposed || width === 0 || height === 0)
        return fill([], width, height);
      const below = dock(width, theme).slice(-Math.ceil(height / 2));
      const room = height - below.length;
      return [
        ...fill(transcript.render(width, room, theme), width, room),
        ...fill(below, width, below.length),
      ];
    },
    scrollBy: transcript.scrollBy,
    toStart: transcript.toStart,
    follow: transcript.follow,
    get following() {
      return transcript.following;
    },
    drew: ({ id }) => transcript.drew(id),
    setToolsExpanded: transcript.setToolsExpanded,
    setHideThinking(hide) {
      hideThinking = hide;
      transcript.setHideThinking(hide);
    },
    dispose() {
      disposed = true;
      clearTimeout(spin);
      transcript.dispose();
    },
  };
}
