import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Bounds the filesystem checks one command costs; a heredoc can name hundreds. */
const MAX_CANDIDATES = 100;

/**
 * The words of each simple command in `command`: quotes and backslashes
 * resolved, split at `;`, `&`, `|`, parentheses, and newlines outside quotes.
 * A redirection ends a word, so `>out.ts` yields `out.ts`. Heredoc bodies come
 * out as more commands, which only adds candidates.
 */
export function shellCommands(command: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let inWord = false;
  let quote: string | undefined;
  const endWord = () => {
    if (inWord) commands[commands.length - 1]?.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (commands[commands.length - 1]?.length) commands.push([]);
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i] as string;
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && i + 1 < command.length) {
        word += command[++i];
      } else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "\\" && i + 1 < command.length) {
      word += command[++i];
      inWord = true;
    } else if (char === "\n" || ";&|()".includes(char)) {
      endCommand();
    } else if (/\s/.test(char) || char === "<" || char === ">") {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return commands.filter((words) => words.length > 0);
}

function expandHome(word: string): string {
  return word.startsWith("~/") ? join(homedir(), word.slice(2)) : word;
}

/**
 * Path-looking strings in one word: the whole word, which may be a quoted
 * path with spaces, unless it expands or globs; and every run of path
 * characters, which reaches into `--file=src/a.ts`, `src/a.ts:12`, and the
 * quoted source of `python -c`.
 */
function pieces(word: string): string[] {
  const found = word.match(/[\w.@+~/-]+/g) ?? [];
  const all = /[$*?[{`\n]/.test(word) ? found : [word, ...found];
  return all.filter(
    (piece) =>
      /[/.]/.test(piece) &&
      !/^\.+$/.test(piece) &&
      !piece.startsWith("-") &&
      piece !== "~",
  );
}

/**
 * The absolute paths a shell command may read or write, resolved against
 * `cwd` and any `cd` before them. Static and deliberately loose: whatever the
 * words name, existing or not, for `existingFiles` to narrow. Paths built at
 * run time (loop variables, `$(…)`, globs the shell expands) are out of reach.
 */
export function bashPaths(command: string, cwd: string): string[] {
  const paths = new Set<string>();
  let dir = cwd;
  for (const [name, ...args] of shellCommands(command)) {
    if (name === "cd" || name === "pushd") {
      const target = args[0];
      if (target === undefined || target === "~") dir = homedir();
      else if (target !== "-") dir = resolve(dir, expandHome(target));
      continue;
    }
    for (const word of [name as string, ...args]) {
      for (const piece of pieces(word)) {
        const path = expandHome(piece);
        paths.add(isAbsolute(path) ? resolve(path) : resolve(dir, path));
        if (paths.size >= MAX_CANDIDATES) return [...paths];
      }
    }
  }
  return [...paths];
}

/** The realpaths of the regular files among `paths`; anything else drops out. */
export async function existingFiles(paths: string[]): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async (path) => {
      try {
        const real = await realpath(path);
        return (await stat(real)).isFile() ? real : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return [
    ...new Set(found.filter((path): path is string => path !== undefined)),
  ];
}
