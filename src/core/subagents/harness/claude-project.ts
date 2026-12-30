/**
 * What the Claude adapter reads from the target worktree itself, so that a
 * stage gets the repository's setup whether or not the user ever trusted
 * the workspace in Claude Code: the project instructions, the project
 * skills' names and the `.mcp.json` servers. The pi adapter takes the
 * skills' files from here. Nothing here reads the user's own Claude
 * files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectInstructions } from "./types.ts";

/**
 * The directories from the worktree's top level down to `cwd`. The top is
 * the nearest ancestor holding a `.git` entry (a linked worktree's is a
 * file); without one, `cwd` stands alone.
 */
export function worktreeDirectories(cwd: string): string[] {
  const start = path.resolve(cwd);
  const chain: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    chain.unshift(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return chain;
    if (path.dirname(dir) === dir) return [start];
  }
}

/** `dir` as the filesystem resolves it, or as given when it cannot. */
function canonical(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * A project file's real path, or undefined when there is no such file.
 * Checked before a byte is read: a checkout is not trusted to say what its
 * files are. One that resolves outside the worktree (a link to the user's
 * own configuration, say) would put text that is not the project's in front
 * of the model, and one that is no regular file (a FIFO) would block this
 * process for good. Both throw; a link to another file of the worktree is
 * that file. The system resolves it (`native`), to the one name it has on
 * disk, where case makes no difference too.
 */
export function projectFile(file: string, top: string): string | undefined {
  try {
    fs.lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Error(`${file} could not be read: ${errorText(error)}`);
  }
  let real: string;
  let regular: boolean;
  try {
    real = fs.realpathSync.native(file);
    regular = fs.statSync(real).isFile();
  } catch (error) {
    throw new Error(`${file} could not be read: ${errorText(error)}`);
  }
  const within = path.relative(canonical(top), real);
  if (within === "" || within.startsWith("..") || path.isAbsolute(within))
    throw new Error(
      `${file} resolves to ${real}, outside the worktree ${top}: it is not read`,
    );
  if (!regular)
    throw new Error(`${file} is not a regular file: it is not read`);
  return real;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Where a part begins that Claude Code reads no import in: a fence, with what
 * is before it in its line, a whole HTML comment, or a whole code span, which
 * ends with its paragraph or list item.
 */
const NO_IMPORTS =
  /^((?:[ >]|[-*+] |\d+[.)] )*)(`{3,}(?=[^`\n]*$)|~{3,})|<!--[\s\S]*?-->|(?<![\\`])(`+)(?!`)(?:(?!\n[ >]*(?:\r?\n|```|~~~|[-*+] |\d+[.)] ))[\s\S])*?(?<!`)\3(?!`)/gm;

/** `text`, which has no tab, with a backtick for each such part, whichever begins first. */
function withoutCode(text: string): string {
  let rest = "";
  let at = 0;
  for (;;) {
    NO_IMPORTS.lastIndex = at;
    const found = NO_IMPORTS.exec(text);
    if (!found) return rest + text.slice(at);
    rest += `${text.slice(at, found.index)}\``;
    at = NO_IMPORTS.lastIndex;
    const [, before, fence] = found;
    if (!fence) continue;
    // The fence that ends the block is as deep in quotations, and at most three
    // columns in, or as far as the first one, or three more than the list item
    // that begins with that. One further in is part of an example.
    const quotes = before.split(">");
    const inside = quotes.at(-1) ?? "";
    const most = inside.trim() ? inside.length + 3 : Math.max(3, inside.length);
    const end = new RegExp(
      `^(?: *>){${quotes.length - 1}} {0,${most}}${fence}[\`~]* *$`,
      "gm",
    );
    end.lastIndex = at;
    at = end.test(text) ? end.lastIndex : text.length;
  }
}

/** The paths a text imports with `@path`, a space in one written `\ `, but the home's. */
function imports(text: string): string[] {
  // A tab is as wide as four columns where Markdown counts them.
  const plain = withoutCode(text.replaceAll("\t", "    "));
  return [...plain.matchAll(/(?<!\S)@(?!~\/)((?:\\ |\S)+)/g)].map((match) =>
    match[1].replaceAll("\\ ", " "),
  );
}

/** How many imports deep Claude Code follows one. */
const IMPORT_HOPS = 4;

/**
 * The project instructions of a launch in `cwd`: each directory's
 * `CLAUDE.md` from the worktree's top level down, or its `AGENTS.md` where
 * it has no `CLAUDE.md`, once per real path. A `CLAUDE.md` that is a link to
 * the `AGENTS.md` beside it is one file. Throws for a file that is there
 * and cannot be read as the project's own (`projectFile`).
 *
 * After each file come those it imports with `@path`, as Claude Code gives
 * them: beside the text that names them, which stays as it is, from the
 * directory of the file that names them, `IMPORT_HOPS` deep. One that is not
 * there or not the project's own is not read, and its `@path` is only text.
 */
export function readProjectInstructions(cwd: string): ProjectInstructions {
  const read = new Map<string, { text: string; hops: number }>();
  const parts: string[] = [];
  const directories = worktreeDirectories(cwd);
  const top = directories[0] ?? cwd;
  /** Takes in `file`, met after `hops` imports; false where there is none. */
  const take = (file: string, hops: number): boolean => {
    const real = projectFile(file, top);
    if (real === undefined) return false;
    let known = read.get(real);
    if (known === undefined) {
      const text = fs.readFileSync(real, "utf8");
      // An image, say, that a text only mentions.
      if (hops > 0 && text.includes("\0")) return false;
      known = { text, hops };
      read.set(real, known);
      if (text.trim() !== "")
        parts.push(`Contents of ${file} (project instructions):\n\n${text}`);
    } else if (hops >= known.hops) return true;
    // A shorter way to a file than before reaches further from it.
    known.hops = hops;
    if (hops < IMPORT_HOPS)
      for (const name of imports(known.text))
        try {
          take(path.resolve(path.dirname(real), name), hops + 1);
        } catch {}
    return true;
  };
  for (const dir of directories)
    for (const name of ["CLAUDE.md", "AGENTS.md"])
      try {
        // A directory with a CLAUDE.md never adds its AGENTS.md.
        if (take(path.join(dir, name), 0)) break;
      } catch (error) {
        throw new Error(`project instructions ${errorText(error)}`);
      }
  return {
    files: [...read.keys()],
    text:
      parts.length === 0
        ? ""
        : `# Project instructions\n\nThe repository's own instructions follow. Follow them as they apply to your task.\n\n${parts.join("\n\n")}`,
  };
}

/**
 * The patterns that keep Claude Code from loading instruction files of its
 * own, beside the ones in `supplied`. Excludes match a file's resolved
 * path, so a `CLAUDE.md` linked to another name escapes the globs and only
 * its real path catches it. `root` anchors the globs at one directory, for
 * a launch that must still load the user's own files.
 */
export function instructionExcludes(
  supplied: readonly string[],
  root?: string,
): string[] {
  const prefix = root === undefined ? "**" : `${root}/**`;
  return [
    `${prefix}/CLAUDE.md`,
    `${prefix}/CLAUDE.local.md`,
    `${prefix}/AGENTS.md`,
    `${prefix}/.claude/rules/**`,
    ...supplied,
  ];
}

/**
 * Every directory with a `SKILL.md` under a `.claude/skills/` between the
 * worktree's top level and `cwd`, top down.
 */
function skillDirectories(cwd: string): { name: string; dir: string }[] {
  const found: { name: string; dir: string }[] = [];
  for (const dir of worktreeDirectories(cwd)) {
    const skills = path.join(dir, ".claude", "skills");
    let entries: string[];
    try {
      entries = fs.readdirSync(skills);
    } catch {
      continue;
    }
    for (const name of entries.sort())
      if (fs.existsSync(path.join(skills, name, "SKILL.md")))
        found.push({ name, dir: path.join(skills, name) });
  }
  return found;
}

/** The names of the project skills visible from `cwd` (`skillDirectories`). */
export function projectSkills(cwd: string): string[] {
  return [...new Set(skillDirectories(cwd).map((skill) => skill.name))];
}

/**
 * The `SKILL.md` of each of those skills, for a harness that is handed
 * paths: only one that is the project's own (`projectFile`), and the file
 * itself, since a harness handed a directory may look further in it than
 * was checked. Any other is left out, as a harness leaves out a skill it
 * cannot load, and so is a hidden directory, a backup say, whose name could
 * take a live skill's.
 */
export function projectSkillPaths(cwd: string): string[] {
  const top = worktreeDirectories(cwd)[0] ?? cwd;
  return skillDirectories(cwd)
    .filter((skill) => !skill.name.startsWith("."))
    .map((skill) => path.join(skill.dir, "SKILL.md"))
    .filter((file) => {
      try {
        return projectFile(file, top) !== undefined;
      } catch {
        return false;
      }
    });
}

/** What Claude Code or git acts on wherever it lies, in a skill's directory too. */
const ACTED_ON = new Set([".claude", ".git"]);

/** Whether `within`, a path relative to a worktree's top, names a skill's file. */
function namesSkillFile(within: string): boolean {
  const [claude, skills, ...rest] = within.split(path.sep);
  return (
    claude === ".claude" &&
    skills === "skills" &&
    rest.length > 0 &&
    !rest.some((part) => ACTED_ON.has(part.toLowerCase()))
  );
}

/**
 * Whether `file`, a path that a tool call names, is a file of the
 * `.claude/skills` at the top of the worktree `top`, there already or yet to
 * be made. Both must say so: the path as it is named, whose directory for the
 * worktree may be another name of it, and where the path really leads. So a
 * link leads neither from a skill to anything else nor from anything else,
 * settings say, to a skill. A file that is not there goes by its nearest
 * ancestor that is. The system itself resolves the links (`native`): Node's
 * own resolution takes a `..` in a link's target back before the link in front
 * of it is followed, and so may name another file than a write reaches.
 *
 * What is no sure yes is a no: a relative path, which only the caller could
 * resolve, one with a `..`, for the same reason, a link that leads nowhere,
 * and what is there and is no regular file.
 */
export function isSkillFile(file: string, top: string): boolean {
  if (!path.isAbsolute(file) || file.split(/[\\/]/).includes(".."))
    return false;
  const named = path.resolve(file);
  try {
    const root = fs.realpathSync.native(top);
    let there = named;
    while (fs.lstatSync(there, { throwIfNoEntry: false }) === undefined)
      there = path.dirname(there);
    const found = fs.realpathSync.native(there);
    const rest = path.relative(there, named);
    const kind = fs.statSync(found);
    if (!(rest === "" ? kind.isFile() : kind.isDirectory())) return false;
    if (!namesSkillFile(path.relative(root, path.join(found, rest))))
      return false;
    // The outermost directory that is the worktree: one further in would be a
    // link back to it, and what comes before that is part of the name.
    let at: string | undefined;
    for (let dir = there; ; dir = path.dirname(dir)) {
      if (fs.realpathSync.native(dir) === root) at = dir;
      if (path.dirname(dir) === dir) break;
    }
    return at !== undefined && namesSkillFile(path.relative(at, named));
  } catch {
    return false;
  }
}

/** The `.mcp.json` servers a stage passes, and the ones it had to leave out. */
export interface ProjectMcp {
  /** Server name to its configuration, variables expanded. */
  servers: Record<string, Record<string, unknown>>;
  /** Why a server, or the whole file, was left out. */
  problems: string[];
}

class MissingVariable extends Error {}

/** `value` with every `${VAR}` and `${VAR:-default}` in its strings expanded. */
function expand(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string")
    return value.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (_, name: string, fallback: string | undefined) => {
        const found = env[name] ?? fallback;
        if (found === undefined) throw new MissingVariable(name);
        return found;
      },
    );
  if (Array.isArray(value)) return value.map((item) => expand(item, env));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expand(item, env)]),
    );
  return value;
}

/**
 * The servers of the worktree's `.mcp.json`, `${VAR}` references expanded
 * from `env`. A server naming a variable that is not set is left out, as
 * Claude Code skips an entry it cannot use, and so is a file that does not
 * parse: each is reported, none fails the launch.
 */
export function readProjectMcp(
  cwd: string,
  env: NodeJS.ProcessEnv,
): ProjectMcp {
  const top = worktreeDirectories(cwd)[0] ?? cwd;
  const file = path.join(top, ".mcp.json");
  const result: ProjectMcp = { servers: {}, problems: [] };
  let raw: string;
  try {
    // The same check as an instruction file's: nothing outside the
    // worktree, and nothing that is not a regular file, is read.
    const real = projectFile(file, top);
    if (real === undefined) return result;
    raw = fs.readFileSync(real, "utf8");
  } catch (error) {
    result.problems.push(
      `MCP servers are not passed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return result;
  }
  let declared: unknown;
  try {
    declared = (JSON.parse(raw) as { mcpServers?: unknown } | null)?.mcpServers;
  } catch (error) {
    result.problems.push(
      `${file} is not valid JSON, so its MCP servers are not passed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return result;
  }
  if (typeof declared !== "object" || declared === null) return result;
  for (const [name, config] of Object.entries(declared)) {
    if (typeof config !== "object" || config === null || Array.isArray(config))
      continue;
    try {
      result.servers[name] = expand(config, env) as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof MissingVariable)) throw error;
      result.problems.push(
        `MCP server "${name}" of ${file} is not passed: \${${error.message}} is not set`,
      );
    }
  }
  return result;
}
