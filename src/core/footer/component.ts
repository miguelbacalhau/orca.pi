import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { plainText, wordsWithin } from "../layout/api.ts";
import { currentRoom, type RoomRuns } from "../modal/api.ts";
import { GIT_COLOR, paint, themeColor } from "../theme/api.ts";
import { projectName } from "./project.ts";
import { shorterStatus, statusColor, VERSION_STATUS } from "./status.ts";

/** Columns kept clear at either end of the row. */
const PADDING_X = 1;

/**
 * Keep names and extension statuses on one physical terminal row, and out
 * of them whatever would move the cursor or ring: a name comes from the
 * file system, a status from anyone.
 */
const singleLine = (text: string): string =>
  plainText(text).replace(/[\n\t]/g, " ");

/**
 * The context window's share in use, the model and the thinking level: the
 * right end of the row, drawn alike for this session and for a room's.
 */
function runs(theme: Theme, divider: string, of: RoomRuns | undefined): string {
  if (!of) return "";
  // Pi's own thresholds: yellow above 70%, red above 90%.
  const percent = of.context?.percent;
  return [
    of.context
      ? theme.fg(
          percent == null
            ? "muted"
            : percent > 90
              ? "error"
              : percent > 70
                ? "warning"
                : "muted",
          percent == null ? "?%" : `${percent.toFixed(1)}%`,
        )
      : "",
    theme.fg("accent", singleLine(of.model ?? "no-model")),
    of.thinking ? theme.fg("warning", singleLine(of.thinking)) : "",
  ]
    .filter(Boolean)
    .join(divider);
}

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
      // In a room it says where that one works, what its extensions say and
      // what its session runs, and nothing of the hub's.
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
      // A status that has less to say instead comes after the others,
      // whatever the order they were set in: it is what gives way.
      const fixed: string[] = [];
      const loose: { key: string; text: string; forms: readonly string[] }[] =
        [];
      for (const [key, status] of said) {
        if (key === VERSION_STATUS) continue;
        const text = singleLine(status);
        // What it says instead is its extension's too, and as little trusted.
        const forms = shorterStatus(key, text)?.map(singleLine).filter(Boolean);
        if (forms?.length) loose.push({ key, text, forms });
        else fixed.push(theme.fg(statusColor(key, text), text));
      }
      /** What each of `loose` says on this row. */
      const shown = loose.map(({ text }) => text);
      const head = join([location, ...fixed]);
      const tail = () =>
        join(
          loose.map(({ key, text }, at) =>
            theme.fg(statusColor(key, text), shown[at] ?? ""),
          ),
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
      // What runs: this session's, or the room's, which is none until known.
      const model = runs(
        theme,
        divider,
        room
          ? room.runs
          : {
              context: ctx.getContextUsage(),
              model: ctx.model?.id,
              thinking: ctx.model?.reasoning ? thinkingLevel() : undefined,
            },
      );
      let right = join([model, version]);
      const left = () => join([head, tail()]);
      // Two columns keep the sides apart, and none where the right has nothing.
      const gap = () => (right ? 2 : 0);
      const over = () =>
        visibleWidth(left()) + gap() + visibleWidth(right) - width;
      // The other Orca gives way first, then what a status may leave out,
      // the last of them first, and only then the left side is cut: the
      // context window's share stays with the model.
      if (over() > 0) right = model;
      for (let at = loose.length - 1; at >= 0 && over() > 0; at--) {
        const { text, forms } = loose[at] as (typeof loose)[number];
        const room = visibleWidth(text) - over();
        const first = forms[0] as string;
        // Cut between two words, while that says a word more than the next form.
        const cut = wordsWithin(text, room);
        shown[at] =
          visibleWidth(cut) > visibleWidth(first) + 1
            ? cut
            : (forms.find((form) => visibleWidth(form) <= room) ??
              (forms.at(-1) as string));
      }
      let row = left();
      if (over() > 0) {
        const available = width - visibleWidth(right) - gap();
        if (available <= 0) {
          return [gutter + truncateToWidth(right, width) + gutter];
        }
        // What is left of such a status outlasts where one is.
        const least = tail();
        const room = available - visibleWidth(least) - 3;
        row =
          least && room > 0
            ? join([truncateToWidth(head, room), least])
            : truncateToWidth(least || head, available);
      }
      return [
        gutter +
          row +
          " ".repeat(
            Math.max(gap(), width - visibleWidth(row) - visibleWidth(right)),
          ) +
          right +
          gutter,
      ];
    },
  };
}
