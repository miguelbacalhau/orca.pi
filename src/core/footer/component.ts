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

/** Columns kept clear at either end of the row. */
const PADDING_X = 1;

const compact = (n: number): string =>
  n < 1000
    ? String(n)
    : n < 1_000_000
      ? `${(n / 1000).toFixed(1)}k`
      : `${(n / 1_000_000).toFixed(1)}m`;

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
      const cwd = ctx.sessionManager.getCwd();
      const home = homedir();
      const path =
        cwd === home
          ? "~"
          : cwd.startsWith(home + sep)
            ? `~${cwd.slice(home.length)}`
            : cwd;
      const branch = data.getGitBranch();
      const location = (short: boolean) =>
        join([
          theme.fg("accent", singleLine(short ? basename(cwd) || cwd : path)),
          branch ? theme.fg("success", singleLine(branch)) : "",
        ]);
      const session = ctx.sessionManager.getSessionName();
      const statuses = join(
        Array.from(data.getExtensionStatuses().values(), (status) =>
          theme.fg("muted", singleLine(status)),
        ),
      );
      const extras = join([
        session ? theme.fg("muted", singleLine(session)) : "",
        statuses,
      ]);

      // Match Pi's session totals, including nested tools and compaction calls.
      const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const entry of ctx.sessionManager.getEntries()) {
        const usage =
          entry.type === "message"
            ? entry.message.role === "assistant" ||
              entry.message.role === "toolResult"
              ? entry.message.usage
              : undefined
            : entry.type === "compaction" || entry.type === "branch_summary"
              ? entry.usage
              : undefined;
        if (!usage) continue;
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          totals[key] += usage[key];
        }
      }
      const tokens = [
        totals.input ? `↑${compact(totals.input)}` : "",
        totals.output ? `↓${compact(totals.output)}` : "",
        totals.cacheRead ? `R${compact(totals.cacheRead)}` : "",
        totals.cacheWrite ? `W${compact(totals.cacheWrite)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      const model = join([
        theme.fg("accent", singleLine(ctx.model?.id ?? "no-model")),
        ctx.model?.reasoning ? theme.fg("warning", thinkingLevel()) : "",
      ]);
      let left = join([location(false), extras]);
      let right = join([tokens ? theme.fg("muted", tokens) : "", model]);
      const fits = () => visibleWidth(left) + 2 + visibleWidth(right) <= width;
      // Extension statuses outlast the session name and token totals: they
      // are the only live signal of background work.
      if (!fits()) left = join([location(true), extras]);
      if (!fits()) left = join([location(true), statuses]);
      if (!fits()) right = model;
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
