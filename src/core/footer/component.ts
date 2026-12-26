import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { plainText } from "../layout/api.ts";
import { currentRoom } from "../modal/api.ts";
import { GIT_COLOR, paint, themeColor } from "../theme/api.ts";
import { projectName } from "./project.ts";
import { statusColor, VERSION_STATUS } from "./status.ts";

/** Columns kept clear at either end of the row. */
const PADDING_X = 1;

/**
 * Keep names and extension statuses on one physical terminal row, and out
 * of them whatever would move the cursor or ring: a name comes from the
 * file system, a status from anyone.
 */
const singleLine = (text: string): string =>
  plainText(text).replace(/[\n\t]/g, " ");

export function createFooter(
  ctx: ExtensionContext,
  theme: Theme,
  data: ReadonlyFooterDataProvider,
  thinkingLevel: () => string,
  tui: { requestRender(): void },
) {
  const unsubscribe = data.onBranchChange(() => tui.requestRender());
  /** What each directory's project is called: looked up once, not per frame. */
  const projects = new Map<string, string>();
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
      let project = projects.get(cwd);
      if (project === undefined) {
        project = projectName(cwd);
        projects.set(cwd, project);
      }
      const branch = place ? place.branch : data.getGitBranch();
      const location = join([
        theme.fg("accent", singleLine(project)),
        branch
          ? paint(theme, themeColor(theme, GIT_COLOR), singleLine(branch))
          : "",
      ]);
      const own = data.getExtensionStatuses();
      const said = room?.statuses ?? own;
      const statuses = join(
        Array.from(said, ([key, status]) => {
          if (key === VERSION_STATUS) return "";
          const text = singleLine(status);
          return theme.fg(statusColor(key, text), text);
        }),
      );
      // Which Orca runs is said only of a room whose session runs another
      // than this one, once both are known.
      const running = room && said.get(VERSION_STATUS);
      const version =
        running &&
        own.has(VERSION_STATUS) &&
        running !== own.get(VERSION_STATUS)
          ? theme.fg("dim", singleLine(running))
          : "";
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
      const model = place
        ? ""
        : join([
            window,
            theme.fg("accent", singleLine(ctx.model?.id ?? "no-model")),
            ctx.model?.reasoning ? theme.fg("warning", thinkingLevel()) : "",
          ]);
      let left = join([location, statuses]);
      let right = join([model, version]);
      // Two columns keep the sides apart, and none where the right has nothing.
      const gap = () => (right ? 2 : 0);
      const fits = () =>
        visibleWidth(left) + gap() + visibleWidth(right) <= width;
      // The other Orca gives way first, and then the end of the left side:
      // the context window's share stays with the model.
      if (!fits()) right = model;
      if (!fits()) {
        const available = width - visibleWidth(right) - gap();
        if (available <= 0) {
          return [gutter + truncateToWidth(right, width) + gutter];
        }
        left = truncateToWidth(left, available);
      }
      return [
        gutter +
          left +
          " ".repeat(
            Math.max(gap(), width - visibleWidth(left) - visibleWidth(right)),
          ) +
          right +
          gutter,
      ];
    },
  };
}
