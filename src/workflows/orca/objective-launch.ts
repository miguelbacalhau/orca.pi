import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultPackageManager,
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  type Exec,
  type ExecutionScope,
  scopedExec,
} from "../../core/execution/api.ts";
import { readSnapshot } from "../../core/worktree/api.ts";
import type { Objective } from "./objective.ts";
import { BEGIN_FLAG, OBJECTIVE_FLAG } from "./objective-child.ts";
import { conversationFile } from "./objective-store.ts";
import { type Repository, repository } from "./store.ts";

/** The entry of the Orca this code is part of. */
export const ORCA_ENTRY = fileURLToPath(
  new URL("../../index.ts", import.meta.url),
);
/** The name every copy of Orca has in its `package.json`. */
const PACKAGE = "orca.pi";
/**
 * Pi's built-in extensions, which `--no-extensions` turns off too. Pi exports
 * no list of them; `objective-launch.test.ts` holds this one against its code.
 */
export const BUILTIN_EXTENSIONS = [
  "llama.cpp",
  "codemode",
  "tool-search",
  "mcp",
];

const within = (directory: string, file: string) => {
  const relative = path.relative(directory, file);
  return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
};
const real = (file: string) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** Whether the extension at `file` is a copy of Orca: its package says so. */
function isOrca(file: string): boolean {
  if (file.startsWith("builtin:")) return false;
  for (let dir = path.dirname(real(file)); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (fs.existsSync(manifest))
      try {
        return JSON.parse(fs.readFileSync(manifest, "utf8")).name === PACKAGE;
      } catch {
        return false;
      }
    if (dir === path.dirname(dir)) return false;
  }
}

/**
 * Whether the session may load what its worktree brings: only by a decision
 * the user stored, never by the trust a Pi happens to run with. The one Pi
 * would apply to that path comes first, then the one for the directory `hub`
 * runs in, when that is in this repository. Nothing is decided here.
 *
 * Undefined with no decision and nothing in the worktree that Pi asks about:
 * it is Pi's to say then, as for a `pi` started there. Told that it is not
 * trusted, the session would go without the skills of `.claude/skills`, which
 * Pi knows nothing of and so never asks about.
 */
async function trusts(
  exec: Exec,
  repo: Repository,
  worktree: string,
  hub: string,
): Promise<boolean | undefined> {
  const store = new ProjectTrustStore(getAgentDir());
  const decided = store.get(worktree);
  if (decided !== null) return decided;
  const around = store.get(hub);
  if (around !== null) {
    const at = await repository(exec, hub).catch(() => undefined);
    if (at?.commonDir === repo.commonDir) return around;
  }
  return hasTrustRequiringProjectResources(worktree) ? false : undefined;
}

/**
 * The extensions a Pi started in `cwd` would load, Orca aside. Pi has no way
 * to leave one out of those it discovers, and an older copy of Orca cannot be
 * asked to stand back, so a session is given its whole list instead. It only
 * reads files: a package that is not installed is left out, and `problem`
 * hears of it.
 */
async function otherExtensions(
  cwd: string,
  trusted: boolean,
  problem: (message: string) => void,
): Promise<string[]> {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, {
    projectTrusted: trusted,
  });
  // Pi would run npm here, in this very process, to find packages of its old
  // versions in npm's global directory. It takes a command it refuses as none.
  settingsManager.applyOverrides({ npmCommand: [""] });
  const { extensions } = await new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager,
    commandOutput: "capture",
    builtinExtensions: BUILTIN_EXTENSIONS,
  }).resolve(async (source) => {
    problem(`Package ${source} is not installed: the session runs without it`);
    return "skip";
  });
  return extensions
    .filter(({ enabled, path: file }) => enabled && !isOrca(file))
    .map(({ path: file }) => file);
}

/**
 * The file of the objective's conversation, made when there is none yet. Pi
 * creates one only with the first message, and what is kept in it before,
 * like the discuss switch, would be gone when the session is opened again. It is
 * Pi that writes the header, into an empty file. Only under `holdLaunch`.
 */
function conversation(repo: Repository, { key, worktree }: Objective): string {
  const file = conversationFile(repo, key);
  if (!fs.existsSync(file)) {
    const draft = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(draft, "", { flag: "wx" });
    SessionManager.open(draft, undefined, worktree);
    fs.renameSync(draft, file);
  }
  return file;
}

/**
 * Why no objective's session can run the Orca at `entry`; undefined when one
 * can. In a worktree of the repository itself it would run code that it, or
 * another session, is changing.
 */
export async function hostingRefused(
  exec: Exec,
  repo: Repository,
  worktree: string,
  entry: string = ORCA_ENTRY,
): Promise<string | undefined> {
  const file = fs.realpathSync(entry);
  const snapshot = await readSnapshot(exec, repo.root);
  if (!snapshot) return `${repo.root} is no bare-repo layout`;
  const home = [...snapshot.entries, ...snapshot.scratch].find((worktree) =>
    within(real(worktree.path), file),
  );
  return (
    home &&
    `This Pi runs Orca from ${home.name}, a worktree of this repository, whose code an objective may change, so it runs no objective's session. Either start Pi with an Orca installed elsewhere (--no-approve leaves the project's own out), or work on this objective in a Pi of its own: cd ${worktree} && pi`
  );
}

/**
 * Whether the Orca at `entry` lies in `repo`, so that `hostingRefused` would
 * refuse it. Told without the list of worktrees, whose readers wait for one
 * that is being added: for a session that starts.
 */
export async function liesIn(
  exec: Exec,
  repo: Repository,
  entry: string = ORCA_ENTRY,
): Promise<boolean> {
  const directory = path.dirname(fs.realpathSync(entry));
  return repository(exec, directory).then(
    ({ commonDir }) => commonDir === repo.commonDir,
    () => false,
  );
}

/**
 * Pi's arguments for the session of `objective`, which loads the Orca at
 * `entry` and no other. Throws when no session can (`hostingRefused`), and
 * once `scope`, which its git commands run in, is cancelled.
 */
export async function sessionArgs(
  repo: Repository,
  objective: Objective,
  options: {
    entry: string;
    /** The directory the hub runs in. */
    hub: string;
    /** The objective is new: an empty conversation starts with its research. */
    begin?: boolean;
    scope: ExecutionScope;
    problem(message: string): void;
  },
): Promise<string[]> {
  const { scope } = options;
  const exec: Exec = { exec: scopedExec(scope) };
  const entry = fs.realpathSync(options.entry);
  const { worktree } = objective;
  const refused = await hostingRefused(exec, repo, worktree, entry);
  scope.assertOpen();
  if (refused !== undefined) throw new Error(refused);
  const trusted = await trusts(exec, repo, worktree, options.hub);
  scope.assertOpen();
  if (trusted === false && hasTrustRequiringProjectResources(worktree))
    options.problem(
      `The session runs without the project's own settings and extensions: ${worktree} is not trusted. To load them, run /trust in a Pi there and open the objective again`,
    );
  const others = await otherExtensions(
    worktree,
    trusted === true,
    options.problem,
  );
  scope.assertOpen();
  return [
    "--mode",
    "rpc",
    ...(trusted === undefined ? [] : [trusted ? "--approve" : "--no-approve"]),
    "--no-extensions",
    // First, so its handlers run before those of the others.
    ...[entry, ...others].flatMap((file) => ["-e", file]),
    `--${OBJECTIVE_FLAG}`,
    objective.key,
    ...(options.begin ? [`--${BEGIN_FLAG}`] : []),
    "--session",
    conversation(repo, objective),
  ];
}
