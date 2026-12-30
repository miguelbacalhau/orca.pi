import * as fs from "node:fs";
import * as path from "node:path";
import type { Exec, ExecutionScope } from "../../core/execution/api.ts";
import { holderOf, scopedExec } from "../../core/execution/api.ts";
import {
  provisionSays,
  provisionWarning,
  provisionWorktree,
  refusedSecrets,
  resolveTrunk,
  secretSays,
} from "../../core/provision/api.ts";
import { integrationGit } from "../../core/worktree/api.ts";
import { renderDigest } from "./documents.ts";
import { noteSetupFailure } from "./health-provision.ts";
import {
  atTip,
  intermittentAt,
  keptPhases,
  type Objective,
  type ObjectiveState,
  verdict,
} from "./objective.ts";
import {
  executorRefusal,
  type ObjectiveOwner,
  ObjectiveUnavailable,
  REMOVAL,
} from "./objective-owner.ts";
import {
  createObjective,
  executorLock,
  journal,
  loadObjective,
  loadRecords,
  namesObjective,
  type ObjectiveRecords,
  objectiveKeys,
  type Runs,
  runsOf,
  stateOf,
  unreadableObjective,
} from "./objective-store.ts";
import { deliveryLines, deliverySays } from "./outcome.ts";
import type { Repository } from "./store.ts";

/**
 * An objective's life in a session, outside its records: creating its
 * branch and worktree, provisioning it, finding it by name or by cwd, and
 * deriving its state with git's answer to "is it merged".
 */

/** Words a slug leaves out: they carry no meaning in a branch name. */
const FILLER = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "so",
  "that",
  "the",
  "to",
  "with",
]);
/** The longest slug (`slugSchema` allows 40 characters). */
const SLUG_LENGTH = 40;
/**
 * The slug an idea names: its first meaningful words, lowercased, ASCII
 * letters and digits only, joined by `-`, at most five words and 40
 * characters, cut at a word. `objective` when no word survives.
 */
export function slugFromIdea(idea: string): string {
  const words = idea
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  const meaningful = words.filter((word) => !FILLER.has(word));
  let slug = "";
  for (const word of (meaningful.length ? meaningful : words).slice(0, 5)) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > SLUG_LENGTH) break;
    slug = next;
  }
  return slug || (words[0]?.slice(0, SLUG_LENGTH) ?? "") || "objective";
}

/**
 * `/obj new [--base <ref>] <idea>`'s text, split: `--base`, anywhere and in
 * either spelling (the last one wins), comes out with the whitespace before
 * it, and the rest is the idea as it was typed, inner spacing and line
 * breaks kept.
 */
export function parseNew(text: string): {
  idea: string;
  base?: string;
} {
  let base: string | undefined;
  const idea = text.replace(
    /(?:^|\s+)--base(?:=(\S*)|\s+(\S+))?(?=\s|$)/g,
    (_match, joined?: string, spaced?: string) => {
      const value = joined ?? spaced;
      if (value === undefined || value === "")
        throw new Error("--base needs a ref");
      base = value;
      return "";
    },
  );
  return { idea: idea.trim(), ...(base ? { base } : {}) };
}

/** Where objective `slug`'s worktree goes: `orca-<slug>` beside the others. */
export function objectiveWorktree(repo: Repository, slug: string): string {
  return path.join(repo.root, `orca-${slug}`);
}

export interface NewObjective {
  idea: string;
  /** What names it and its branch, where the idea's first words should not. */
  title?: string;
  /** The base the user named, else the default worktree's branch. */
  base: string | null;
  /** Where the session is: names the base when nothing else does. */
  cwd: string;
}
/**
 * Creates objective `idea`: branch `feature/<slug>` from the base, worktree
 * `orca-<slug>` on it, then the records. Refuses an existing branch, a
 * worktree directory or registration already there, and a base that names
 * no commit. Provisioning is the caller's, after: it runs in the
 * background while research does.
 */
export async function createObjectiveWorktree(
  exec: Exec,
  repo: Repository,
  init: NewObjective,
): Promise<Objective> {
  const git = integrationGit(exec, repo.commonDir);
  const slug = slugFromIdea(init.title ?? init.idea);
  const branch = `feature/${slug}`;
  const ref = `refs/heads/${branch}`;
  const worktree = objectiveWorktree(repo, slug);
  let base = init.base;
  if (base === null) {
    const current = await exec.exec(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: init.cwd },
    );
    const name = current.stdout.trim();
    if (current.code !== 0 || name === "" || name === "HEAD")
      throw new Error(
        "No default worktree branch to start from; name one with --base <ref>",
      );
    base = name;
  }
  const commit = await git
    .resolve(base)
    .catch(() => Promise.reject(new Error(`Base ${base} names no commit`)));
  await git.run(["check-ref-format", ref]);
  if (await git.resolve(ref).catch(() => undefined))
    throw new Error(
      `Branch ${branch} already exists; describe the idea differently, or remove the branch`,
    );
  if (fs.existsSync(worktree))
    throw new Error(
      `Worktree ${path.basename(worktree)} already exists at ${worktree}`,
    );
  await git.createWorktree({ path: worktree, newBranch: branch, commit });
  return createObjective(repo, {
    slug,
    // The title is one line; the idea stays as it was given.
    title: (init.title ?? init.idea).trim().split(/\s+/).join(" "),
    idea: init.idea,
    base: { ref: base, commit },
    worktree,
  });
}

/**
 * Provisions the objective worktree as it arrives: secrets, then
 * `.orca/setup`. Journals the outcome, and resolves the warning (undefined
 * when provisioning succeeded); never rejects, a cancelled scope included.
 * The warning is for a model. `says` gets what a person is told of the same,
 * and of each secret file that was not linked, when there is something.
 */
export async function provisionObjective(
  repo: Repository,
  objective: Objective,
  scope: ExecutionScope,
  says?: (text: string) => void,
): Promise<string | undefined> {
  let warning: string | undefined;
  const name = path.basename(objective.worktree);
  try {
    const result = await noteSetupFailure(
      { exec: scopedExec(scope) },
      repo,
      await provisionWorktree(
        { exec: scopedExec(scope) },
        repo.root,
        objective.worktree,
        "created",
        {
          secrets: true,
          signal: scope.signal,
          onSpawn: (child) =>
            scope.registerChild({
              kill: child.kill,
              drain: () => child.exited,
            }),
        },
      ),
      { cwd: objective.worktree, objective: objective.key },
    );
    warning = provisionWarning(result);
    const refused = refusedSecrets(result).flatMap(
      (secret) => secretSays(secret) ?? [],
    );
    const said = [
      ...(refused.length
        ? [
            `${refused.length} secret file${refused.length === 1 ? " was" : "s were"} not linked into ${name}:`,
            ...refused.map((line) => `  ${line}`),
          ]
        : []),
      ...(provisionSays(result, name)?.split("\n") ?? []),
    ];
    if (said.length) says?.(said.join("\n"));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    warning = `Provisioning: interrupted — ${why}`;
    says?.(setupCutOff(name, why));
  }
  try {
    journal(repo, objective.key, "provisioned", { warning: warning ?? null });
  } catch {
    // The warning still reaches the conversation through the promise.
  }
  return warning;
}

/** What a person is told of a worktree whose setup did not run to its end. */
export const setupCutOff = (name: string, why?: string): string =>
  `The setup of ${name} did not run to its end${why ? ` (${why})` : ""}, so it may lack dependencies. /health status says whether the setup script is at fault.`;

/** The same of one that failed in a session before this one, whose output is not at hand. */
export const setupFailedBefore = (name: string): string =>
  `The setup of ${name} failed when it ran, so it may lack dependencies. /health status says whether the setup script is at fault.`;

/** Whether `feature/<slug>` is in the trunk: the `landed` question. */
export async function mergedIntoTrunk(
  exec: Exec,
  repo: Repository,
  objective: Objective,
): Promise<boolean> {
  try {
    const trunk = await resolveTrunk(exec, repo.root);
    if (!trunk) return false;
    const result = await exec.exec(
      "git",
      ["merge-base", "--is-ancestor", `refs/heads/${objective.branch}`, trunk],
      { cwd: repo.root },
    );
    return result.code === 0;
  } catch {
    return false;
  }
}
/**
 * `read` as it stands at the branch's tip (`atTip`), with the derived state.
 * Git is asked about the merge only once every phase is done, and about the
 * tip only once something was judged.
 */
export async function readAtTip(
  exec: Exec,
  repo: Repository,
  read: ObjectiveRecords,
): Promise<{
  records: ObjectiveRecords;
  state: ObjectiveState;
  /**
   * The same from what the records and git said here, by what the locks say
   * then: whoever keeps the answer asks this, so that no lock is part of it.
   */
  stateWith: (runs: Runs) => ObjectiveState;
}> {
  const { objective, plan, verification } = read;
  const { archive, branch } = objective;
  const merged =
    !archive &&
    !!plan?.phases.length &&
    plan.phases.every((p) => p.state === "done") &&
    (await mergedIntoTrunk(exec, repo, objective));
  const tip = archive
    ? archive.tip
    : verification.last || verification.failure
      ? await integrationGit(exec, repo.commonDir)
          .resolve(`refs/heads/${branch}`)
          .catch(() => undefined)
      : undefined;
  const records = atTip(read, tip, merged || archive !== undefined);
  const stateWith = (runs: Runs) => stateOf(records, merged, runs);
  return {
    records,
    state: stateWith(runsOf(repo, objective.key)),
    stateWith,
  };
}

/** The commit a failure is proven against, or why there is none. */
export type Base = { commit: string } | { none: string };
/**
 * The commit that `tip` of the objective's branch is built on: where it and
 * the base ref part, asked of git since a rebase or a merge moves it. Without
 * one sure answer there is none, since another commit may excuse a failure of
 * the objective's own: so may the tip itself, once the base has the finished
 * phases.
 */
export async function currentBase(
  exec: Exec,
  repo: Repository,
  { objective, plan }: Pick<ObjectiveRecords, "objective" | "plan">,
  tip: string,
): Promise<Base> {
  const { ref } = objective.base;
  // Where `/obj new` resolved the ref: HEAD, for one, is another in each worktree.
  const { code, stdout } = await exec.exec(
    "git",
    ["merge-base", "--all", "--end-of-options", ref, tip],
    { cwd: repo.commonDir },
  );
  const [commit, ...others] = stdout.split("\n").filter(Boolean);
  if (code > 1) return { none: `git finds no ${ref} to compare with` };
  if (commit === undefined)
    return { none: `the branch has nothing in common with ${ref}` };
  if (others.length)
    return { none: `the branch and ${ref} part at more than one commit` };
  if (commit === tip && keptPhases(plan).some((p) => p.state === "done"))
    return { none: `${ref} has the finished phases already` };
  return { commit };
}

/**
 * How many commits the base of `objective` has, as its ref is in this
 * repository now, that its branch lacks. Undefined when that cannot be told,
 * or matters no more.
 */
export async function behindBase(
  exec: Exec,
  repo: Repository,
  objective: Objective,
  state: ObjectiveState,
): Promise<number | undefined> {
  if (objective.archive || state === "landed") return undefined;
  try {
    const { code, stdout } = await exec.exec(
      "git",
      [
        "rev-list",
        "--count",
        "--end-of-options",
        `refs/heads/${objective.branch}..${objective.base.ref}`,
      ],
      { cwd: repo.commonDir },
    );
    return code === 0 ? Number(stdout.trim()) : undefined;
  } catch {
    return undefined;
  }
}
/** What a digest says of that, when there is something. */
export const behindLines = (objective: Objective, behind?: number): string[] =>
  behind
    ? [
        `Behind ${objective.base.ref}: ${behind} commit${behind === 1 ? "" : "s"}`,
      ]
    : [];

/**
 * The digest of objective `key`, with its derived state: for the user, or
 * `forModel`, which gets the ids of the scope with its counts.
 */
export async function objectiveDigest(
  exec: Exec,
  repo: Repository,
  key: string,
  forModel = false,
): Promise<{
  records: ObjectiveRecords;
  state: ObjectiveState;
  digest: string;
}> {
  const { records, state } = await readAtTip(
    exec,
    repo,
    loadRecords(repo, key),
  );
  const digest = renderDigest(records, state, undefined, forModel);
  const word = verdict(records.report, records.verification);
  // With a phase still to build the digest has no line of the acceptance:
  // a verdict of it is then never said without the checks that passed only
  // when run again.
  const again = ["verified", "failed"].includes(word)
    ? intermittentAt(records.verification)
    : undefined;
  return {
    records,
    state,
    digest: [
      digest,
      `Deliverable: ${deliverySays(records)}${again && !digest.includes(again) ? ` · ${again}` : ""}`,
      ...deliveryLines(records).map((line) => `  ${line}`),
      ...behindLines(
        records.objective,
        await behindBase(exec, repo, records.objective, state),
      ),
    ].join("\n"),
  };
}

/** The objectives whose records read, newest first; a broken one is left out. */
function readable(repo: Repository): Objective[] {
  return objectiveKeys(repo)
    .reverse()
    .flatMap((key) => {
      try {
        return [loadObjective(repo, key)];
      } catch {
        return [];
      }
    });
}
/**
 * The objective `ref` names: its key, or its slug (the newest one not
 * archived, else the newest). Throws when the only objective of that name
 * does not read (one written under another version, say): it exists.
 */
export function findObjective(
  repo: Repository,
  ref: string,
): Objective | undefined {
  const objectives = readable(repo);
  const byKey = objectives.find((o) => o.key === ref);
  if (byKey) return byKey;
  const bySlug = objectives.filter((o) => o.slug === ref);
  const found = bySlug.find((o) => !o.archive) ?? bySlug[0];
  if (found) return found;
  // None reads under that name: say why when one exists and does not read.
  for (const key of objectiveKeys(repo).reverse()) {
    if (!namesObjective(key, ref)) continue;
    const unreadable = unreadableObjective(repo, key);
    if (unreadable) throw new Error(unreadable.refusal);
  }
  return undefined;
}
const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
/**
 * The objective whose worktree holds `cwd`, if any and not archived: what
 * `session_start` loads, so switching into `orca-<slug>` lands in it.
 */
export function objectiveAtPath(
  repo: Repository,
  cwd: string,
): string | undefined {
  const here = real(cwd);
  return readable(repo).find((o) => {
    if (o.archive) return false;
    const worktree = real(o.worktree);
    return here === worktree || here.startsWith(`${worktree}${path.sep}`);
  })?.key;
}

/**
 * Holds, for its removal, every objective not archived that may own the
 * worktree at `checkout`: those whose record names it, and those that do not
 * read but whose key names its slug, which may run under another build.
 * Returns their release; when one refuses, throws and holds none.
 */
export function holdCheckout(
  owner: Pick<ObjectiveOwner, "hold">,
  repo: Repository,
  checkout: string,
): () => void {
  const releases: (() => void)[] = [];
  const release = () => {
    for (const each of releases.splice(0)) each();
  };
  const here = real(checkout);
  const slug = /^orca-(.+)$/.exec(path.basename(here))?.[1];
  try {
    for (const key of objectiveKeys(repo)) {
      const unreadable = unreadableObjective(repo, key);
      if (unreadable) {
        if (unreadable.archived || !slug || !namesObjective(key, slug))
          continue;
      } else {
        const { archive, worktree } = loadObjective(repo, key);
        if (archive || real(worktree) !== here) continue;
      }
      releases.push(owner.hold(repo, key, REMOVAL));
      // An older build's loop holds no session lease.
      if (holderOf(executorLock(repo, key)))
        throw new ObjectiveUnavailable(
          executorRefusal(
            repo,
            key,
            `Objective ${key} has a build running in another Orca build: stop it there first`,
          ),
        );
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** The order objectives are listed in by state: what wants attention first. */
export const STATE_ORDER: ObjectiveState[] = [
  "active",
  "blocked",
  "planning",
  "researching",
  "discussing",
  "ready",
  "verify",
  "idle",
  "landed",
];
