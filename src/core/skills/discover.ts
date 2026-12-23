import * as fs from "node:fs";
import * as path from "node:path";

/** The directories right under `<dir>/.claude/skills/` that hold a `SKILL.md`. */
function skillsOf(dir: string): string[] {
  const root = path.join(dir, ".claude", "skills");
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith("."))
    .sort()
    .map((name) => path.join(root, name))
    .filter((skill) => fs.existsSync(path.join(skill, "SKILL.md")));
}

/**
 * Claude Code's skill directories: the user's in `home`, then those of each
 * of the project's `dirs`. Only direct children count, as in Claude Code, so
 * what it nests in `~/.claude/skills/synced/` for its own use stays out. Pi
 * keeps the first skill of a name, so a user's wins over a project's.
 */
export function claudeSkills(home: string, dirs: readonly string[]): string[] {
  return [...new Set([home, ...dirs].flatMap(skillsOf))];
}
