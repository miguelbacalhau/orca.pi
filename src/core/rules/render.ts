import type { Rule } from "./parse.ts";

const SENTINEL_OPEN = "<!-- pi-rules: ";
const SENTINEL_CLOSE = " -->";

/** A path-scoped rule and the glob that brought it in. */
export interface Match {
  rule: Rule;
  glob: string;
}

/** One rule in the tag pi uses for `AGENTS.md`, so the model treats both alike. */
function instructions(rule: Rule, scope?: string): string {
  const attributes = scope ? ` scope="${scope}"` : "";
  return `<project_instructions path="${rule.path}"${attributes}>\n${rule.body}\n</project_instructions>\n`;
}

/** The unconditional rules as a block appended to the system prompt. */
export function renderAlways(rules: Rule[]): string {
  const entries = rules.map((rule) => `${instructions(rule)}\n`).join("");
  return `\n\n<project_rules>\n\n${entries}</project_rules>\n`;
}

/**
 * The matched rules as a text block attached to a tool result, led by a
 * sentinel line naming their realpaths: the session log is where a later
 * `session_start` or compaction learns which rules the model already has.
 */
export function renderScoped(matches: Match[]): string {
  const paths = JSON.stringify(matches.map(({ rule }) => rule.path));
  const entries = matches
    .map(({ rule, glob }) => instructions(rule, `matched: ${glob}`))
    .join("\n");
  return `${SENTINEL_OPEN}${paths}${SENTINEL_CLOSE}\n${entries}`;
}

/** The realpaths a `renderScoped` text names, or none for any other text. */
export function sentinelPaths(text: string): string[] {
  if (!text.startsWith(SENTINEL_OPEN)) return [];
  const end = text.indexOf("\n");
  const line = end === -1 ? text : text.slice(0, end);
  if (!line.endsWith(SENTINEL_CLOSE)) return [];
  try {
    const paths: unknown = JSON.parse(
      line.slice(SENTINEL_OPEN.length, -SENTINEL_CLOSE.length),
    );
    return Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}
