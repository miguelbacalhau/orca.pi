import * as path from "node:path";
import { DynamicBorder, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Key,
  matchesKey,
  SelectList,
  type SelectListTheme,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import type { AgentMetadata } from "./types.ts";

const MAX_VISIBLE = 10;
/** ASCII markers, padded to one width, so rows line up in every terminal. */
const ACTIVE_MARK = "[run]";
const IDLE_MARK = "     ";
const MAX_TAIL_LINES = 100;
const LIST_TITLE = "Agents";
const LIST_HELP = "↑↓ navigate • enter open • esc close";
const TAIL_HELP = "esc back";
const EMPTY_MESSAGE = "no subagents yet";
const EMPTY_TAIL_MESSAGE = "(no output yet)";
const TRUNCATION_NOTICE = "… earlier output truncated";

/**
 * Builds the `/agents` viewer handed to `ctx.ui.custom()`.
 *
 * Two states: a `SelectList` over the agent snapshot (newest first, running
 * ones marked) and a tail of the selected agent's output file, refreshed by an
 * interval that polls the injected reader and re-renders only when the file
 * grew. The agent list itself is a snapshot — only the opened tail polls.
 */
export function createAgentsViewerComponent(params: {
  tui: TUI;
  theme: Theme;
  /** Already newest-first, as `listAgents` returns them. */
  agents: AgentMetadata[];
  /** The subagents directory the agents were listed from. */
  dir: string;
  /** Reads an output file; returns "" when it is missing or unreadable. */
  readFile: (file: string) => string;
  pollIntervalMs: number;
  done: () => void;
}): Component & { dispose?(): void } {
  const { tui, theme, agents, dir, readFile, pollIntervalMs, done } = params;

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const dim = (text: string) => theme.fg("dim", text);

  let finished = false;
  let state: "list" | "tail" = "list";
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let tailAgent: AgentMetadata | null = null;
  let tailText = "";

  const container = new Container();
  const topBorder = new DynamicBorder(accent);
  const bottomBorder = new DynamicBorder(accent);
  const titleText = new Text(accent(theme.bold(LIST_TITLE)), 1, 0);
  const bodyText = new Text("", 1, 0);
  const emptyText = new Text(muted(EMPTY_MESSAGE), 1, 0);
  const helpText = new Text(dim(LIST_HELP), 1, 0);

  const listTheme: SelectListTheme = {
    selectedPrefix: accent,
    selectedText: accent,
    description: muted,
    scrollInfo: dim,
    // Never reached — the viewer does not filter — but the theme shape
    // requires it, so it stays consistent with the rest of the list.
    noMatch: () => theme.fg("warning", "  no agents"),
  };

  const selectList =
    agents.length > 0
      ? new SelectList(
          agents.map((agent) => ({
            value: agent.id,
            label: `${agent.status === "running" ? ACTIVE_MARK : IDLE_MARK} ${agent.name} (${agent.status})`,
            description: agent.description,
          })),
          MAX_VISIBLE,
          listTheme,
        )
      : null;

  /**
   * The visible window of the tail: the last `MAX_TAIL_LINES` lines, with a
   * notice when earlier output was dropped. There is no scrollback.
   */
  const tailBody = (): string => {
    if (tailText === "") {
      return dim(EMPTY_TAIL_MESSAGE);
    }
    const lines = tailText.split("\n");
    if (lines.length <= MAX_TAIL_LINES) {
      return lines.join("\n");
    }
    return [
      dim(TRUNCATION_NOTICE),
      ...lines.slice(lines.length - MAX_TAIL_LINES),
    ].join("\n");
  };

  const rebuildContainer = (): void => {
    container.clear();
    container.addChild(topBorder);
    if (state === "tail" && tailAgent) {
      titleText.setText(
        accent(theme.bold(`${tailAgent.name} — ${tailAgent.status}`)),
      );
      bodyText.setText(tailBody());
      helpText.setText(dim(TAIL_HELP));
      container.addChild(titleText);
      container.addChild(bodyText);
    } else {
      titleText.setText(accent(theme.bold(LIST_TITLE)));
      helpText.setText(dim(LIST_HELP));
      container.addChild(titleText);
      container.addChild(selectList ?? emptyText);
    }
    container.addChild(helpText);
    container.addChild(bottomBorder);
  };

  const outputFileFor = (agent: AgentMetadata): string =>
    agent.outputFile ?? path.join(dir, `${agent.id}.txt`);

  const stopPolling = (): void => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const openTail = (agent: AgentMetadata): void => {
    const file = outputFileFor(agent);
    tailAgent = agent;
    tailText = readFile(file);
    state = "tail";
    rebuildContainer();
    // The runner only appends, so a length change is growth: cheap to check
    // and enough to avoid re-rendering an unchanged file every interval.
    pollTimer = setInterval(() => {
      const full = readFile(file);
      if (full.length === tailText.length) {
        return;
      }
      tailText = full;
      rebuildContainer();
      tui.requestRender();
    }, pollIntervalMs);
  };

  const closeTail = (): void => {
    stopPolling();
    tailAgent = null;
    tailText = "";
    state = "list";
    rebuildContainer();
  };

  const finish = (): void => {
    if (finished) {
      return;
    }
    finished = true;
    stopPolling();
    done();
  };

  const openHighlighted = (): void => {
    const current = selectList?.getSelectedItem();
    if (!current) {
      return;
    }
    const agent = agents.find((candidate) => candidate.id === current.value);
    if (agent) {
      openTail(agent);
    }
  };

  rebuildContainer();

  return {
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (finished) {
        // Input queued before the viewer closed (or was disposed) must not
        // reopen a tail: that would start an interval nothing is left to stop.
        return;
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        // One "leave this level" gesture: out of the tail, then out of the
        // viewer.
        if (state === "tail") {
          closeTail();
        } else {
          finish();
        }
        tui.requestRender();
        return;
      }
      if (state === "tail") {
        return;
      }
      if (matchesKey(data, Key.enter)) {
        openHighlighted();
      } else {
        selectList?.handleInput(data);
      }
      tui.requestRender();
    },
    dispose: () => {
      finished = true;
      stopPolling();
    },
  };
}
