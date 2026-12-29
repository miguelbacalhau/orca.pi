/**
 * The scratch worktree of one agent, for a task that builds beside the user's
 * work: made at the commit the session's directory is on, set up as a
 * spike's is, and removed after only when the agent left nothing in it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  type Exec,
  ExecutionScope,
  quitting,
  scopedExec,
} from "../../core/execution/api.ts";
import {
  provisionWarning,
  provisionWorktree,
} from "../../core/provision/api.ts";
import {
  endScratchProcesses,
  integrationGit,
  isScratch,
  locateRepo,
  removeScratch,
  scratchBusy,
  scratchIdentity,
  scratchName,
} from "../../core/worktree/api.ts";
import { Refusal } from "./choice.ts";

/** Where a scratch worktree is to be, and of what. */
export interface Place {
  commonDir: string;
  /** The directory it is made in. */
  beside: string;
  /** The root of the layout whose setup it gets; none outside such a layout. */
  root?: string;
  commit: string;
}

export interface Scratch extends Place {
  path: string;
  identity: string;
  /** What was in it before the agent began (`filesOf`); nothing when that could not be read. */
  files: ReadonlyMap<string, string> | undefined;
  /** Why its setup failed, when it did. */
  provisioning?: string;
}

/**
 * Where a scratch worktree of the repository at `cwd` goes: beside its other
 * worktrees, or, in an ordinary checkout, whose neighbours are not Orca's to
 * put anything beside, in `elsewhere`.
 */
export async function placeFor(
  exec: Exec,
  cwd: string,
  elsewhere: string,
): Promise<Place> {
  const git = integrationGit(exec, cwd);
  let commonDir: string;
  let commit: string;
  try {
    commonDir = await git.repository();
    commit = await git.resolve("HEAD");
  } catch {
    throw new Refusal(
      "No agent was started: there is no commit here to make a worktree of.",
      "Leave `worktree` out: the agent then works in this directory.",
    );
  }
  const found = await locateRepo(exec, cwd);
  if (found.kind === "none") return { commonDir, commit, beside: elsewhere };
  return { commonDir, commit, beside: found.root, root: found.root };
}

/** Runs `work` in a scope of its own, and returns once all it started is gone. */
async function scoped<T>(
  work: (exec: Exec, scope: ExecutionScope) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const scope = new ExecutionScope(signal);
  try {
    return await work({ exec: scopedExec(scope) }, scope);
  } finally {
    scope.close();
    await scope.drain();
  }
}

/**
 * Every file in the checkout at `cwd`, whatever git says of it, with what
 * changes whenever it is written, replaced or made to look untouched.
 */
async function filesOf(cwd: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const look = async (inside: string): Promise<void> => {
    const at = path.join(cwd, inside);
    for (const entry of await fs.promises.readdir(at, {
      withFileTypes: true,
    })) {
      const name = path.join(inside, entry.name);
      // Says where the worktree's repository is; as a directory it is another's.
      if (name === ".git" && entry.isDirectory()) files.set(name, "");
      else if (entry.isDirectory()) await look(name);
      else {
        const { ino, size, ctimeNs } = fs.lstatSync(path.join(cwd, name), {
          bigint: true,
        });
        files.set(name, `${ino}:${size}:${ctimeNs}`);
      }
    }
  };
  await look("");
  return files;
}

/** A worktree that was not made whole, and has something in it: it is kept at `path`. */
export class HalfMade extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * Makes the worktree `name` at `place`, and sets it up without secrets, until
 * `signal` cuts it off. One that was not made whole is removed only while
 * nothing is in it: a hook of the repository's, or whoever found it there, may
 * have put something beside what git did (`HalfMade`).
 */
export async function makeScratch(
  place: Place,
  name: string,
  signal: AbortSignal,
): Promise<Scratch> {
  const at = path.join(place.beside, scratchName(name));
  fs.mkdirSync(place.beside, { recursive: true });
  // Exclusive: a path that exists is somebody else's.
  fs.mkdirSync(at);
  const made = { ...place, path: at, identity: scratchIdentity(at) };
  try {
    await scoped(
      (exec) =>
        integrationGit(exec, place.commonDir).createWorktree({
          path: at,
          detach: true,
          commit: place.commit,
        }),
      signal,
    );
    signal.throwIfAborted();
    const { root } = place;
    const provisioning =
      root === undefined
        ? undefined
        : provisionWarning(
            await scoped(
              (exec, scope) =>
                provisionWorktree(exec, root, at, "created", {
                  secrets: false,
                  signal: scope.signal,
                  onSpawn: (child) =>
                    scope.registerChild({
                      kill: child.kill,
                      drain: () => child.exited,
                    }),
                }),
              signal,
            ),
          );
    signal.throwIfAborted();
    return {
      ...made,
      files: await filesOf(at).catch(() => undefined),
      ...(provisioning === undefined ? {} : { provisioning }),
    };
  } catch (error) {
    if (
      isScratch(at, made.identity) &&
      fs.readdirSync(at).some((name) => name !== ".git")
    )
      throw new HalfMade(at, error);
    await scoped((exec) => removeScratch(exec, place, at, made.identity)).catch(
      () => {},
    );
    throw error;
  }
}

/**
 * What is left in the worktree, in a few words; nothing when it is as it was
 * made, by the files in it and by git: only git knows what is staged, and what
 * came beside its files while the setup still ran, which made them otherwise.
 */
async function leftIn(
  exec: Exec,
  scratch: Scratch,
): Promise<string | undefined> {
  const git = integrationGit(exec, scratch.path);
  if ((await git.resolve("HEAD")) !== scratch.commit) return "commits";
  const { files } = scratch;
  if (!files) return "what could not be compared with what it began with";
  const now = await filesOf(scratch.path);
  const others = [...new Set([...now.keys(), ...files.keys()])].filter(
    (name) => now.get(name) !== files.get(name),
  );
  if (others.length > 0)
    return `files that were written, changed or removed there (${few(others)})`;
  const changes = await git.run([
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  return changes === ""
    ? undefined
    : `changes that git has not committed (${few(changes.split("\n").map((line) => line.trim().replace(/^\S+ +/, "")))})`;
}
const few = (names: readonly string[]): string =>
  `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

/** What is checked out in a worktree that is kept: its agent may have committed there, on a branch of its own. */
export async function checkedOut({ path: at }: Scratch): Promise<string> {
  try {
    return await scoped(async (exec) => {
      const git = integrationGit(exec, at);
      const head = (await git.resolve("HEAD")).slice(0, 10);
      const branch = await git.run(["branch", "--show-current"]);
      return `at commit ${head} and on ${branch ? `branch ${branch}` : "no branch"}`;
    });
  } catch {
    return "which git cannot read";
  }
}

/**
 * Settles the worktree once its agent is gone: ends what the agent left
 * running there, and removes it when every file in it is as it was made,
 * those that git ignores too, and git has nothing uncommitted. Whatever is in doubt keeps it. Returns why it
 * is still there, or nothing once it is gone.
 */
export async function settleScratch(
  scratch: Scratch,
): Promise<string | undefined> {
  try {
    return await scoped(async (exec) => {
      const { path: at, identity } = scratch;
      if (!isScratch(at, identity)) return undefined;
      const running = await endScratchProcesses(exec, at, identity);
      if (running !== undefined) return running;
      // The process has no time left to look: nothing is removed unseen.
      if (quitting()) return "it was not looked at as the session ended";
      const left = await leftIn(exec, scratch);
      if (left !== undefined) return `it holds ${left}`;
      // Whoever came to work there meanwhile stays.
      const working = await scratchBusy(exec, at, identity);
      if (working !== undefined) return working;
      await removeScratch(exec, scratch, at, identity);
      return undefined;
    });
  } catch (error) {
    return `it could not be settled: ${error instanceof Error ? error.message : String(error)}`;
  }
}
