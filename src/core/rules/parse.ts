import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

/** Who a rule belongs to: `~/.claude/rules/`, or a project's `.claude/rules/`. */
export type RuleSource = "user" | "project";

/** One `.claude/rules/**\/*.md` file, parsed. */
export interface Rule {
  /** The file's realpath: its identity for dedupe and for the sentinel. */
  path: string;
  source: RuleSource;
  /**
   * The directory `paths` globs are relative to: the one holding the rule's
   * `.claude/`, or the worktree top-level for a user rule.
   */
  base: string;
  /** The `paths` globs; absent when the rule is unconditional. */
  globs?: string[];
  body: string;
}

/** `text` split on the commas outside any `{…}`, so a brace keeps its alternatives. */
function splitGlobs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "{") depth++;
    else if (char === "}" && depth > 0) depth--;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * `paths` as written, normalised to its globs: a YAML list keeps its string
 * entries, a string splits on its top-level commas. Empty and non-string
 * entries drop out, and nothing left means the rule has no `paths` at all.
 */
export function normalizePaths(value: unknown): string[] | undefined {
  const entries = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : typeof value === "string"
      ? splitGlobs(value)
      : [];
  const globs = entries.map((entry) => entry.trim()).filter(Boolean);
  return globs.length > 0 ? globs : undefined;
}

/**
 * A rule file's globs and body. Pi's `parseFrontmatter` already strips a BOM
 * and normalises CRLF; malformed YAML throws, and the caller skips the file.
 */
export function parseRule(raw: string): Pick<Rule, "globs" | "body"> {
  const { frontmatter, body } = parseFrontmatter<{ paths?: unknown }>(raw);
  const globs =
    typeof frontmatter === "object" && frontmatter !== null
      ? normalizePaths(frontmatter.paths)
      : undefined;
  return globs ? { globs, body: body.trim() } : { body: body.trim() };
}
