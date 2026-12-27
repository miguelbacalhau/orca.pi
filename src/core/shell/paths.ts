import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { plainText } from "../layout/api.ts";

const SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** What a tool of Pi's reads `file` as: a leading `@` marks a mention, and a file may be named by its URL. */
function read(file: string): string {
  const named = file.replace(SPACES, " ").replace(/^@/, "");
  if (!named.startsWith("file://")) return named;
  try {
    return fileURLToPath(named);
  } catch {
    return named;
  }
}

/** The file that a tool of Pi's takes `file` for; `~` is the home. */
export const namedPath = (file: string, cwd: string): string =>
  path.resolve(
    cwd,
    read(file).replace(/^~(?=\/|$)/, () => homedir()),
  );

/**
 * `file` as a row of the chat names it, on one line: from `cwd`, where the
 * session works, if it is in there, and from the user's home as `~`.
 */
export function shownPath(file: string, cwd: string): string {
  const flat = plainText(read(file)).replace(/\s*\n\s*/g, " ");
  if (!path.isAbsolute(flat)) return flat && path.normalize(flat);
  const inside = (root: string) => {
    if (!root || !path.isAbsolute(root)) return undefined;
    const from = path.relative(root, flat);
    return /^\.\.(?:\/|$)/.test(from) ? undefined : from;
  };
  const here = inside(cwd);
  if (here !== undefined) return here || ".";
  const home = inside(homedir());
  if (home === undefined) return flat;
  return home ? `~/${home}` : "~";
}
