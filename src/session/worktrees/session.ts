import * as fs from "node:fs";
import * as path from "node:path";
import {
  type ExtensionContext,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { carryDiscussion } from "../discuss/api.ts";

/**
 * pi's session directory for a cwd: `<agentDir>/sessions/<encoded cwd>/`,
 * the encoding `SessionManager` applies (leading separator dropped, every
 * separator and colon replaced by `-`, wrapped in `--`). Mirrored here
 * because pi does not export it and `/worktree remove` has to find the
 * directory of a checkout that no longer exists.
 */
export function sessionDirFor(
  cwd: string,
  agentDir: string = getAgentDir(),
): string {
  const resolved = path.resolve(cwd);
  const safe = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.resolve(agentDir), "sessions", safe);
}

/** The session file to switch into, and the file it was forked from when there was one. */
export interface PreparedSession {
  file: string;
  /** The current session's file, present when `file` carries its history. */
  forkedFrom: string | undefined;
}

/**
 * Writes the session file a switch to `targetCwd` will open.
 *
 * When the current session has a file on disk it is forked: every entry,
 * compaction summaries included, is copied into a new file whose header cwd
 * is the target, so the conversation follows the user. pi only writes a
 * session file once an assistant message exists, so a session that has not
 * reached that point — and an in-memory `--no-session` one — has no file to
 * fork; the switch then opens a fresh session, whose header is written here
 * because pi resolves the cwd of a session it opens from that header, with
 * discuss mode when this session is in it.
 */
export function prepareSession(
  current: Pick<ExtensionContext["sessionManager"], "getSessionFile">,
  targetCwd: string,
  agentDir: string = getAgentDir(),
): PreparedSession {
  const sessionDir = sessionDirFor(targetCwd, agentDir);
  const source = current.getSessionFile();
  if (source !== undefined && fs.existsSync(source)) {
    const forked = SessionManager.forkFrom(source, targetCwd, sessionDir);
    const file = forked.getSessionFile();
    if (file === undefined) {
      throw new Error("forked session has no file");
    }
    return { file, forkedFrom: source };
  }
  const created = SessionManager.create(targetCwd, sessionDir);
  const file = created.getSessionFile();
  const header = created.getHeader();
  if (file === undefined || header === null) {
    throw new Error("created session has no file");
  }
  // pi creates the session directory only when it first writes a file itself.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  carryDiscussion(created);
  fs.writeFileSync(
    file,
    [header, ...created.getEntries()]
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join(""),
    { flag: "wx" },
  );
  return { file, forkedFrom: undefined };
}

/** Deletes a session file if it still exists; a missing file is not an error. */
export function removeSessionFile(file: string): void {
  fs.rmSync(file, { force: true });
}

/** Deletes every session pi stored for `cwd`. */
export function removeSessionDir(cwd: string, agentDir?: string): void {
  fs.rmSync(sessionDirFor(cwd, agentDir), { recursive: true, force: true });
}
