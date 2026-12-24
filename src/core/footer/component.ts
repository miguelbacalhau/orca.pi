import { homedir } from "node:os";
import { basename, sep } from "node:path";
import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { currentRoom } from "../modal/api.ts";
import { formatCount } from "../subagents/api.ts";
import { GIT_COLOR, paint, themeColor } from "../theme/api.ts";
import { statusColor, VERSION_STATUS } from "./status.ts";

/** Columns kept clear at either end of the row. */
const PADDING_X = 1;

/** Keep paths, names, and extension statuses on one physical terminal row. */
const singleLine = (text: string): string =>
  stripTerminalSequences(text).replace(/[\r\n\t]/g, " ");

export function createFooter(
  ctx: ExtensionContext,
  theme: Theme,
  data: ReadonlyFooterDataProvider,
  thinkingLevel: () => string,
  tui: { requestRender(): void },
) {
  const unsubscribe = data.onBranchChange(() => tui.requestRender());
  return {
    dispose: unsubscribe,
    invalidate() {},
    render(outerWidth: number): string[] {
      if (outerWidth <= 0) return [""];
      const gutter = " ".repeat(outerWidth > PADDING_X * 2 ? PADDING_X : 0);
      const width = outerWidth - gutter.length * 2;
      const divider = theme.fg("dim", " · ");
      const join = (parts: string[]) => parts.filter(Boolean).join(divider);
      // In a room it says where that one works and what its extensions say;
      // its model is the room's to say.
      const room = currentRoom();
      const place = room?.place;
      const cwd = place?.cwd ?? ctx.sessionManager.getCwd();
      const home = homedir();
      const path =
        cwd === home
          ? "~"
          : cwd.startsWith(home + sep)
            ? `~${cwd.slice(home.length)}`
            : cwd;
      const branch = place ? place.branch : data.getGitBranch();
      const location = (short: boolean) =>
        join([
          theme.fg("accent", singleLine(short ? basename(cwd) || cwd : path)),
          branch
            ? paint(theme, themeColor(theme, GIT_COLOR), singleLine(branch))
            : "",
        ]);
      const session = place ? undefined : ctx.sessionManager.getSessionName();
      const said = room?.statuses ?? data.getExtensionStatuses();
      const statuses = join(
        Array.from(said, ([key, status]) => {
          if (key === VERSION_STATUS) return "";
          const text = singleLine(status);
          return theme.fg(statusColor(key, text), text);
        }),
      );
      const running = said.get(VERSION_STATUS);
      const version = running ? theme.fg("dim", singleLine(running)) : "";
      const extras = join([
        session ? theme.fg("muted", singleLine(session)) : "",
        statuses,
      ]);

      // Match Pi's session totals, including nested tools, compaction
      // calls, and usage recorded on its own. Tokens only: no cost is shown.
      const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const entry of ctx.sessionManager.getEntries()) {
        const usage =
          entry.type === "message"
            ? entry.message.role === "assistant" ||
              entry.message.role === "toolResult"
              ? entry.message.usage
              : undefined
            : entry.type === "compaction" ||
                entry.type === "branch_summary" ||
                entry.type === "usage"
              ? entry.usage
              : undefined;
        if (!usage) continue;
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          totals[key] += usage[key];
        }
      }
      const tokens = [
        totals.input ? `↑${formatCount(totals.input)}` : "",
        totals.output ? `↓${formatCount(totals.output)}` : "",
        totals.cacheRead ? `R${formatCount(totals.cacheRead)}` : "",
        totals.cacheWrite ? `W${formatCount(totals.cacheWrite)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      // Pi's own thresholds: yellow above 70%, red above 90%.
      const context = ctx.getContextUsage();
      const percent = context?.percent;
      const window =
        context === undefined
          ? ""
          : theme.fg(
              percent == null
                ? "muted"
                : percent > 90
                  ? "error"
                  : percent > 70
                    ? "warning"
                    : "muted",
              percent == null ? "?%" : `${percent.toFixed(1)}%`,
            );
      const model = join([
        window,
        theme.fg("accent", singleLine(ctx.model?.id ?? "no-model")),
        ctx.model?.reasoning ? theme.fg("warning", thinkingLevel()) : "",
      ]);
      const usage = tokens ? theme.fg("muted", tokens) : "";
      let left = join([location(false), extras]);
      const rest = place ? "" : join([usage, model]);
      let right = join([rest, version]);
      const fits = () => visibleWidth(left) + 2 + visibleWidth(right) <= width;
      // The version goes first. Extension statuses outlast the session
      // name and the token totals: they are the only live signal of
      // background work. The context window's share stays with the model.
      if (!fits()) right = rest;
      if (!fits()) left = join([location(true), extras]);
      if (!fits()) left = join([location(true), statuses]);
      if (!fits() && !place) right = model;
      if (!fits()) {
        const available = width - visibleWidth(right) - 2;
        if (available <= 0) {
          return [gutter + truncateToWidth(right, width) + gutter];
        }
        left = truncateToWidth(left, available);
      }
      return [
        gutter +
          left +
          " ".repeat(
            Math.max(2, width - visibleWidth(left) - visibleWidth(right)),
          ) +
          right +
          gutter,
      ];
    },
  };
}
