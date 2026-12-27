import * as path from "node:path";
import {
  createReadToolDefinition,
  SkillInvocationMessageComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { plainText } from "../layout/api.ts";
import { chip, FileText, type RowSource } from "../notice/api.ts";
import {
  type Call,
  type CallGroups,
  type CallRow,
  callRenderers,
  drawsAs,
  type Renderers,
  shownPath,
  soFar,
  whyFailed,
} from "../shell/api.ts";
import { TOOL_COLOR } from "../theme/api.ts";

/** A skill's voice, whoever loaded it. */
const SKILL: RowSource = { name: "Skill", color: TOOL_COLOR };

/** The voice of the model's reads of files. */
const READ: RowSource = { name: "Read", color: TOOL_COLOR };

/** The skill a `read` call loads, named by its directory as pi names it. */
function skillRead(args: unknown): string | undefined {
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  if (typeof file !== "string" || path.basename(file) !== "SKILL.md")
    return undefined;
  // On one row, whatever the directory is called.
  return (
    plainText(path.basename(path.dirname(file)))
      .replace(/\s+/g, " ")
      .trim() || undefined
  );
}

/** Files Pi may draw as a picture under the row, which then has to name them. */
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

/**
 * Whether a `read` call reads a file for itself, and so is one of its
 * reply's: not one that loads a skill, nor one of a picture, which keeps a
 * row of its own above what Pi draws of it.
 */
export function readsFile(name: string, args: unknown): boolean {
  if (name !== "read" || skillRead(args) !== undefined) return false;
  const { path: a, file_path: b } = (args ?? {}) as Record<string, unknown>;
  const file = b ?? a;
  return typeof file !== "string" || !PICTURE.test(file);
}

/** The file a call reads, in a line: its path, and the line it starts at. */
function fileOf({ args, cwd }: Call): string {
  const { path: a, file_path: b, offset } = args;
  const file = b ?? a;
  if (typeof file !== "string") return "";
  return (
    shownPath(file, cwd) + (typeof offset === "number" ? `:${offset}` : "")
  );
}

/** The line it reads to, where it asked for so many: `-120`, or `:1-30` from the start. */
function lastLine({ args: { offset, limit } }: Call): string {
  if (typeof limit !== "number") return "";
  return typeof offset === "number" ? `-${offset + limit - 1}` : `:1-${limit}`;
}

const row = (base: Renderers): CallRow => ({
  tool: "read",
  source: (call) => (skillRead(call.args) === undefined ? READ : SKILL),
  shares: (args) => readsFile("read", args),
  one(call, opened) {
    const skill = skillRead(call.args);
    if (skill !== undefined)
      return {
        text: {
          runs: `Loading ${skill}`,
          came: `Loaded ${skill}`,
          failed: `${skill} could not be read`,
          lost: skill,
        }[call.state],
        details:
          call.state === "failed" && !opened
            ? whyFailed(call.result?.text ?? "")
            : [],
      };
    return {
      text: fileOf(call) + (opened ? lastLine(call) : ""),
      file: true,
      // Opened, what its tool said is under it.
      details:
        call.state === "failed" && !opened
          ? whyFailed(call.result?.text ?? "")
          : [],
    };
  },
  several: (group, call) =>
    group.working
      ? { text: soFar(group.count, "reads", fileOf(call)) }
      : {
          text: `${group.count} reads`,
          details: group.failed ? [`${group.failed} failed`] : [],
        },
  // Laid out when it is first drawn: coloring a file costs, and most are
  // never opened.
  result: (result, options, theme, context, call) => () => {
    const shown = base.renderResult?.(
      call.state === "failed"
        ? { ...result, content: [{ type: "text", text: call.result?.text }] }
        : result,
      options,
      theme,
      context,
    );
    return shown && new FileText(shown);
  },
});

/**
 * How `read` draws, in the chat's one grammar. A call that loads a skill is
 * a row of its own under the skill's name; the files a reply reads are one
 * row, until one of them is opened, and then each with what `base` shows of
 * it. A `read` that another extension draws keeps its look.
 */
export const skillReadRenderers = <R extends Renderers>(
  base: R,
  groups?: CallGroups,
): R =>
  drawsAs(base, PIS) ? { ...base, ...callRenderers(row(base), groups) } : base;

/** Pi's drawing of a read, the same for each of them. */
const PIS = createReadToolDefinition("/");

/** The label pi starts a `/skill:name` block with, as wide as the chip. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR bold on and off are ESC [ 1 m and ESC [ 22 m.
const LABEL = /\x1b\[1m\[skill\]\x1b\[22m/;

const PLAIN = Symbol.for("orca.pi:skill-block-render");
type Render = SkillInvocationMessageComponent["render"];

/**
 * Puts the chip in place of the `[skill]` label of pi's `/skill:name` block.
 * Pi offers no renderer for that block, so its component's `render` is
 * wrapped, once per process however often the extension loads. Both are
 * seven columns, so nothing moves; a pi that labels it otherwise keeps its own.
 */
export function chipSkillBlocks(theme: Theme): void {
  const proto = SkillInvocationMessageComponent.prototype as {
    render: Render;
    [PLAIN]?: Render;
  };
  proto[PLAIN] ??= proto.render;
  const plain = proto[PLAIN];
  proto.render = function (this: SkillInvocationMessageComponent, width) {
    return plain
      .call(this, width)
      .map((row) =>
        row.replace(LABEL, () => chip(theme, { ...SKILL, name: "skill" })),
      );
  };
}
