import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { Exec } from "../../core/execution/api.ts";
import {
  besideMarkdown,
  isMarkdown,
  onlyMarkdown,
  resolveTrunk,
} from "../../core/provision/api.ts";
import { type Command, identifier } from "./contracts.ts";
import { readInstalled } from "./installed.ts";
import { atomicText } from "./store.ts";

/**
 * `.orca/checks.json`: the repository's checks, beside `.orca/setup`,
 * machine-local and never committed. The doctor derives and proves them;
 * the controller runs them and gates on their exit codes. `phase` checks
 * gate every item (each review round, every publication); `final` checks
 * run only in final acceptance.
 */
export const repoCheckSchema = Type.Object(
  {
    id: identifier,
    /** A shell command, run as `bash -c <run>`. */
    run: Type.String({ minLength: 1 }),
    /** Seconds. */
    timeout: Type.Integer({ minimum: 1, maximum: 3600 }),
    gate: Type.Union([Type.Literal("phase"), Type.Literal("final")]),
    /**
     * The repository paths a final check reads: files or directories. Final
     * acceptance leaves the check out where an objective changed none of
     * them. Without it the check always runs.
     */
    paths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    ),
  },
  { additionalProperties: false },
);
export type RepoCheck = Static<typeof repoCheckSchema>;

/**
 * Why the `paths` of `check` cannot be: only a final check has them, and
 * each is a literal path from the root, as git names it in a tree. Whatever
 * git would read as something else (a glob, `.`, a trailing slash), or
 * cannot be asked at all (a NUL), never matches an entry there, and the check would run every time unnoticed.
 */
export function pathsRefusal(check: RepoCheck): string | undefined {
  if (check.paths === undefined) return undefined;
  if (check.gate !== "final")
    return `check ${check.id} has paths, which only a final check may have`;
  const bad = check.paths.find(
    (file) =>
      path.isAbsolute(file) ||
      /[*?[\]\\\0]/.test(file) ||
      file.split("/").some((part) => ["", ".", ".."].includes(part)),
  );
  return bad === undefined
    ? undefined
    : `check ${check.id} has the path "${bad}", which is no literal path from the root`;
}

/** A source's digest, or `-` when the trunk does not hold it. */
const digestSchema = Type.String({ pattern: "^([0-9a-f]{64}|-)$" });

export const checksFileSchema = Type.Object(
  {
    provenance: Type.Object(
      {
        derivedAt: Type.String({ minLength: 1 }),
        /** Repository path → sha256 of what the trunk holds there. */
        sources: Type.Record(Type.String(), digestSchema),
      },
      { additionalProperties: false },
    ),
    checks: Type.Array(repoCheckSchema),
  },
  { additionalProperties: false },
);
export type ChecksFile = Static<typeof checksFileSchema>;

/** `<root>/.orca/checks.json`. */
export function checksFile(root: string): string {
  return path.join(root, ".orca", "checks.json");
}

export type ChecksRead =
  | { state: "absent" }
  | { state: "invalid"; reason: string }
  | { state: "valid"; file: ChecksFile };

/** The installed file, validated; never throws. */
export function readChecks(root: string): ChecksRead {
  let text: string;
  try {
    text = fs.readFileSync(checksFile(root), "utf8");
  } catch (error) {
    // Only a file that is not there is absent: one that cannot be opened is
    // there, and whoever would write a new one has to know.
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? { state: "absent" }
      : {
          state: "invalid",
          reason: `it cannot be opened (${code ?? "unknown error"}): fix its permissions, or delete it`,
        };
  }
  return parseChecks(text);
}

/** What the text of a checks file comes to. */
function parseChecks(text: string): Exclude<ChecksRead, { state: "absent" }> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid", reason: "not JSON" };
  }
  if (!Check(checksFileSchema, value))
    return { state: "invalid", reason: "schema mismatch" };
  const ids = value.checks.map((check) => check.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate !== undefined)
    return { state: "invalid", reason: `duplicate check id ${duplicate}` };
  const refusal = value.checks.map(pathsRefusal).find(Boolean);
  if (refusal !== undefined) return { state: "invalid", reason: refusal };
  return { state: "valid", file: value };
}

/**
 * The sha256 of what `rev` holds at each path: a blob's bytes or a tree's
 * listing, so a change anywhere under a directory moves it. `-` for a path
 * the tree does not hold.
 */
export async function sourceDigests(
  exec: Exec,
  root: string,
  rev: string | undefined,
  sources: readonly string[],
): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const source of [...new Set(sources)].sort()) {
    const shown =
      rev === undefined
        ? undefined
        : await exec.exec("git", ["cat-file", "-p", `${rev}:${source}`], {
            cwd: root,
          });
    digests[source] =
      shown === undefined || shown.code !== 0
        ? "-"
        : createHash("sha256").update(shown.stdout).digest("hex");
  }
  return digests;
}

/**
 * `sourceDigests` as the provenance keeps them: Markdown counts for nothing.
 * A directory that holds some has the digest of what else is in it, and `-`
 * when there is nothing else.
 */
async function provenanceDigests(
  exec: Exec,
  root: string,
  rev: string | undefined,
  sources: readonly string[],
): Promise<Record<string, string>> {
  const kept = sources.filter((source) => !isMarkdown(source));
  const digests = await sourceDigests(exec, root, rev, kept);
  for (const [source, rest] of await besideMarkdown(exec, root, rev, kept))
    digests[source] = rest ?? "-";
  return digests;
}

/** How many commits of a directory are looked through for what a file from before was made from. */
const LOOK_BACK = 20;

/**
 * Whether the directory `source` moved by Markdown alone since `recorded`,
 * the digest of its whole listing, which provenance held before it left
 * Markdown out. The digest names no object, so the listing it is of is
 * looked for in the directory's own history. Not found is no yes.
 */
async function movedByMarkdown(
  exec: Exec,
  root: string,
  rev: string,
  source: string,
  recorded: string,
): Promise<boolean> {
  const git = (...args: string[]) =>
    exec.exec("git", ["--literal-pathspecs", ...args], { cwd: root });
  const type = await git("cat-file", "-t", `${rev}:${source}`);
  if (type.code === 0 && type.stdout.trim() !== "tree") return false;
  const log = await git(
    "log",
    "--format=%H",
    `--max-count=${LOOK_BACK}`,
    rev,
    "--",
    source,
  );
  if (log.code !== 0) return false;
  for (const commit of [rev, ...log.stdout.split("\n").filter(Boolean)]) {
    const then = await sourceDigests(exec, root, commit, [source]);
    if (then[source] === recorded)
      return onlyMarkdown(
        await git(
          "diff-tree",
          "-r",
          "-z",
          "--name-only",
          "--no-renames",
          commit,
          rev,
          "--",
          source,
        ),
      );
  }
  return false;
}

/** How one list of checks differs from another, by id: their order is none. */
export interface CheckEdits {
  added: RepoCheck[];
  removed: RepoCheck[];
  changed: { from: RepoCheck; to: RepoCheck }[];
}

/** Whether two checks are one in all that a check has. */
export const sameCheck = (a: RepoCheck, b: RepoCheck): boolean =>
  checkLine(a) === checkLine(b);

/** What makes `after` of `before`. */
export function checkEdits(
  before: readonly RepoCheck[],
  after: readonly RepoCheck[],
): CheckEdits {
  const was = new Map(before.map((check) => [check.id, check]));
  const is = new Set(after.map((check) => check.id));
  return {
    added: after.filter((check) => !was.has(check.id)),
    removed: before.filter((check) => !is.has(check.id)),
    changed: after.flatMap((to) => {
      const from = was.get(to.id);
      return from && !sameCheck(from, to) ? [{ from, to }] : [];
    }),
  };
}

/** Whether two lists have the same checks, in whatever order. */
export function sameChecks(
  a: readonly RepoCheck[],
  b: readonly RepoCheck[],
): boolean {
  const { added, removed, changed } = checkEdits(a, b);
  return added.length + removed.length + changed.length === 0;
}

/** Whether two texts of a checks file hold the same checks; one that does not read is like no other. */
export function sameChecksText(a: string, b: string): boolean {
  const [one, other] = [parseChecks(a), parseChecks(b)];
  return (
    one.state === "valid" &&
    other.state === "valid" &&
    sameChecks(one.file.checks, other.file.checks)
  );
}

/**
 * What Orca's record says of the installed checks `file`: those it last
 * wrote there, and those it last proposed when that is known. Undefined when
 * the record is of another file: its provenance is not the one it was
 * written with.
 */
export function recordedChecks(
  root: string,
  file: ChecksFile,
): { stamped: RepoCheck[]; proposed?: RepoCheck[] } | undefined {
  const record = readInstalled(root, "checks");
  const stamped = record && parseChecks(record.stamped);
  if (stamped?.state !== "valid") return undefined;
  const provenance = ({ provenance: { derivedAt, sources } }: ChecksFile) =>
    JSON.stringify([derivedAt, Object.entries(sources).sort()]);
  if (provenance(file) !== provenance(stamped.file)) return undefined;
  const proposed =
    record?.proposed === undefined ? undefined : parseChecks(record.proposed);
  return {
    stamped: stamped.file.checks,
    ...(proposed?.state === "valid" ? { proposed: proposed.file.checks } : {}),
  };
}

/** What is known of installed checks beside their state. */
interface Edited {
  /** Whether they are others than those Orca last wrote there. Absent when nobody knows: that is never "no". */
  edited?: boolean;
}

/** Whether the installed checks still match their sources at the trunk tip. */
export type ChecksStatus =
  | { state: "absent" }
  | { state: "invalid"; reason: string }
  | ({ state: "current"; file: ChecksFile } & Edited)
  | ({
      state: "drifted";
      file: ChecksFile;
      changed: string[];
      /** A digest of what the trunk holds of the sources now, Markdown aside. */
      current: string;
    } & Edited);

/**
 * Read-only: whether `.orca/checks.json` exists, validates, and still
 * matches the sources its provenance recorded at `trunk` (the bare
 * repository's default branch when omitted). Drift names each source
 * whose content moved or that appeared or went away. A change of Markdown
 * is no drift, whatever the file's provenance names.
 */
export async function checksStatus(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<ChecksStatus> {
  const read = readChecks(root);
  if (read.state !== "valid") return read;
  const wrote = recordedChecks(root, read.file)?.stamped;
  const known = {
    file: read.file,
    ...(wrote ? { edited: !sameChecks(wrote, read.file.checks) } : {}),
  };
  const recorded = read.file.provenance.sources;
  const rev = await resolveTrunk(exec, root, trunk);
  const now = await provenanceDigests(exec, root, rev, Object.keys(recorded));
  const changed: string[] = [];
  for (const source of Object.keys(now).sort()) {
    if (recorded[source] === now[source]) continue;
    if (
      rev !== undefined &&
      recorded[source] !== "-" &&
      (await movedByMarkdown(exec, root, rev, source, recorded[source]))
    )
      continue;
    changed.push(source);
  }
  return changed.length
    ? {
        state: "drifted",
        ...known,
        changed,
        current: createHash("sha256")
          .update(JSON.stringify(Object.entries(now).sort()))
          .digest("hex"),
      }
    : { state: "current", ...known };
}

export interface InstallChecksOptions {
  /** Repository paths the checks were derived from. */
  sources: readonly string[];
  trunk?: string;
  date?: Date;
  /**
   * Called with the file's text right before it is put in its place, with
   * nothing awaited between the two: it throws to keep what is installed.
   */
  before?: (text: string) => void;
}

/**
 * Writes `<root>/.orca/checks.json` with fresh provenance, atomically.
 * The only writer of that provenance. Returns the file written.
 */
export async function installChecks(
  exec: Exec,
  root: string,
  checks: readonly RepoCheck[],
  options: InstallChecksOptions,
): Promise<ChecksFile> {
  const rev = await resolveTrunk(exec, root, options.trunk);
  const file: ChecksFile = {
    provenance: {
      derivedAt: (options.date ?? new Date()).toISOString(),
      sources: await provenanceDigests(exec, root, rev, options.sources),
    },
    checks: [...checks],
  };
  if (!Check(checksFileSchema, file))
    throw new Error("the checks do not match the checks.json schema");
  const refusal = checks.map(pathsRefusal).find(Boolean);
  if (refusal !== undefined) throw new Error(refusal);
  const text = `${JSON.stringify(file, null, 2)}\n`;
  options.before?.(text);
  atomicText(checksFile(root), text);
  return file;
}

/** A check as the run options carry it: `bash -c <run>`, its timeout in milliseconds. */
export function toCommand(check: RepoCheck): Command {
  // Without its paths: a command is what runs, and the same line of another.
  return {
    id: check.id,
    command: "bash",
    args: ["-c", check.run],
    timeout: check.timeout * 1000,
  };
}

/** One line per check, as the approval lists and diffs them. */
export function checkLine(check: RepoCheck): string {
  // What it reads is in the head, where no command's text can look like it,
  // and as JSON, so that two lists never read alike and none breaks the line.
  // A line without paths is as it always was.
  return `${check.id} (${check.gate}, ${check.timeout}s${check.paths ? `, reads ${JSON.stringify(check.paths)}` : ""}): ${check.run}`;
}

/** How many checks there are, and how many of them run only at a build's end. */
export function countChecks(checks: readonly RepoCheck[]): string {
  const final = checks.filter((c) => c.gate === "final").length;
  return `${checks.length} check${checks.length === 1 ? "" : "s"}${final ? ` (${final} only at the end of a build)` : ""}`;
}

/** Whether the installed checks have none that runs after each phase, without which no build starts. */
export const lacksPhaseCheck = (status: ChecksStatus): boolean =>
  (status.state === "current" || status.state === "drifted") &&
  !status.file.checks.some((check) => check.gate === "phase");

/** The checks half of the readiness line; anything but `current` with a phase check warns. */
export function checksReadiness(status: ChecksStatus): string {
  if (lacksPhaseCheck(status))
    return "Checks: none runs after each phase, so no build can start";
  switch (status.state) {
    case "current":
      return `Checks: up to date (${countChecks(status.file.checks)}${status.edited ? ", edited by hand since they were tested" : ""})`;
    case "absent":
      return "Checks: none yet, so no build can start";
    case "invalid":
      return `Checks: .orca/checks.json cannot be read (${status.reason}), so no build can start`;
    case "drifted":
      return `Checks: may be out of date, ${status.changed.length} file${status.changed.length === 1 ? "" : "s"} they were made from changed`;
  }
}

export function projectCommands(root: string): Command[] {
  const current = readChecks(root);
  return current.state === "valid" ? current.file.checks.map(toCommand) : [];
}
