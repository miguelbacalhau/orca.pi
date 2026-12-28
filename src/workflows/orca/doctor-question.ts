import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { type Exec, withLock } from "../../core/execution/api.ts";
import {
  fingerprint,
  probeManifest,
  resolveTrunk,
  setupFile,
} from "../../core/provision/api.ts";
import { checksFile, sourceDigests } from "./checks.ts";
import { repoCheckSchema } from "./contracts.ts";
import { atomicText, type Repository } from "./store.ts";

/**
 * What the doctor asks the user in the chat, as a record of the repository:
 * what it could not work out (`open`), or the setup script and the checks it
 * proved and would install (`proposal`), the checks alone where the installed
 * script still works and is kept. The record is the question: it is
 * asked again from it, a reply is checked against its id, and an install
 * takes the script and the checks from it and from nowhere else, so what is
 * installed is what was shown. One waits per repository; a newer pass
 * replaces it.
 */

/** The version of the record: one of another is not read, and waits for nobody. */
export const DOCTOR_QUESTION_VERSION = 2;

const text = Type.String({ minLength: 1 });
const reason = Type.Object(
  { id: text, why: Type.String() },
  { additionalProperties: false },
);
/** A problem a health validator confirmed of the installed setup or checks. */
const problemSchema = Type.Object(
  {
    cause: Type.String(),
    evidence: Type.Array(Type.String()),
    improvement: Type.String(),
  },
  { additionalProperties: false },
);
const base = {
  version: Type.Literal(DOCTOR_QUESTION_VERSION),
  /** It stays the same for as long as the question waits, over every session. */
  id: text,
  at: text,
  /** The document that asks it, as it was put in the chat. */
  document: Type.Object(
    { title: text, summary: Type.String(), details: Type.String() },
    { additionalProperties: false },
  ),
  /** What the pass was to fix, which the next one is told again. */
  problem: Type.Optional(problemSchema),
  /** The health item an install settles, and what the user had decided of it by then. */
  item: Type.Optional(
    Type.Object(
      {
        dir: text,
        id: text,
        decided: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
  ),
};
const digest = Type.Union([Type.String(), Type.Null()]);

export const doctorQuestionSchema = Type.Union([
  Type.Object(
    { ...base, kind: Type.Literal("open") },
    {
      additionalProperties: false,
    },
  ),
  Type.Object(
    {
      ...base,
      kind: Type.Literal("proposal"),
      trunk: Type.Optional(text),
      /** Absent when the installed script is kept: the proposal is the checks alone. */
      setup: Type.Optional(
        Type.Object(
          {
            candidate: text,
            sources: Type.Array(Type.String()),
            /** The one line the installed script's header keeps of its proof. */
            verified: Type.String(),
            /** What the script expects under `.orca/secrets`, as its author said it. */
            secrets: Type.String(),
          },
          { additionalProperties: false },
        ),
      ),
      /**
       * What the script that is kept was made from, in a proposal of checks
       * alone: they were proven beside it, and hold no longer than it does.
       */
      kept: Type.Optional(Type.Array(Type.String())),
      checks: Type.Object(
        {
          /** The checks that passed: none means that no checks are offered. */
          proven: Type.Array(repoCheckSchema),
          sources: Type.Array(Type.String()),
          leftOut: Type.Array(reason),
          alwaysRun: Type.Array(reason),
        },
        { additionalProperties: false },
      ),
      /**
       * What the proposal was made and shown against: the files it was worked
       * out from, as the main branch held them, and the two installed files.
       * An install is refused once any of it is another.
       */
      against: Type.Object(
        {
          sources: text,
          setup: digest,
          checks: digest,
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);
export type DoctorQuestion = Static<typeof doctorQuestionSchema>;
export type DoctorProposal = Extract<DoctorQuestion, { kind: "proposal" }>;

/** A question before it has its id. */
export type NewDoctorQuestion =
  | Omit<Extract<DoctorQuestion, { kind: "open" }>, "id">
  | Omit<DoctorProposal, "id">;

/** `value` with the keys of every object in one order, so that equal content writes equally. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, one]) => one !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, one]) => [key, ordered(one)]),
  );
}

/** The digest of all that `question` shows and would install: everything but its id. */
function contentDigest(question: NewDoctorQuestion & { id?: string }): string {
  const { id: _id, ...content } = question;
  return createHash("sha256")
    .update(JSON.stringify(ordered(content)))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Gives `question` its id, which binds the question to its content: it ends
 * with a digest of the document that is shown and of the script and the
 * checks an install would take. A record whose content is not what its id
 * was given for is no question (`readDoctorQuestion`), so a reply to a
 * document installs what that document showed or nothing. That is against
 * drift and mix-ups, not against whoever can write to `.orca`.
 */
export function identified(question: NewDoctorQuestion): DoctorQuestion {
  return {
    ...question,
    id: `doctor-${randomUUID()}-${contentDigest(question)}`,
  } as DoctorQuestion;
}

/** Whether `question` is what its id was given for. */
const bound = (question: DoctorQuestion): boolean =>
  question.id.endsWith(`-${contentDigest(question)}`);

/** Where the question of the repository stored at `repo` is kept. */
export function doctorQuestionFile(repo: Repository): string {
  return path.join(repo.storage, "doctor", "question.json");
}

/**
 * Runs `body` with the question's lock held: whoever replaces the question
 * and whoever takes it away only if it is still a certain one do so in
 * turn, in this Pi and in every other.
 */
function locked<T>(
  repo: Repository,
  body: () => T extends Promise<unknown> ? never : T,
): T {
  const directory = path.dirname(doctorQuestionFile(repo));
  fs.mkdirSync(directory, { recursive: true });
  return withLock(
    path.join(directory, "question.lock"),
    "The setup's question is being written by another Pi: try again",
    body,
  );
}

/**
 * The question that waits; undefined when none does, the record is not one
 * this Orca reads, or its content is not what its id was given for.
 */
export function readDoctorQuestion(
  repo: Repository,
): DoctorQuestion | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(doctorQuestionFile(repo), "utf8"));
  } catch {
    return undefined;
  }
  return Check(doctorQuestionSchema, value) && bound(value) ? value : undefined;
}

/** Has `question` wait, in the place of whatever did, which is returned. */
export function writeDoctorQuestion(
  repo: Repository,
  question: DoctorQuestion,
): DoctorQuestion | undefined {
  if (!Check(doctorQuestionSchema, question) || !bound(question))
    throw new Error("Invalid question about the setup");
  return locked(repo, () => {
    const before = readDoctorQuestion(repo);
    atomicText(
      doctorQuestionFile(repo),
      `${JSON.stringify(question, null, 2)}\n`,
    );
    return before;
  });
}

/**
 * Question `id` waits no more. False when it is not the one that waits: a
 * newer pass, here or in another Pi, replaced it, and that one stays. The
 * look and the removal are one step under the question's lock.
 */
export function withdrawDoctorQuestion(repo: Repository, id: string): boolean {
  return locked(repo, () => {
    if (readDoctorQuestion(repo)?.id !== id) return false;
    fs.rmSync(doctorQuestionFile(repo), { force: true });
    return true;
  });
}

/** What an installed file is told by in `against`. */
export const digestOf = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

const sha = (file: string): string | null => {
  try {
    return digestOf(fs.readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/**
 * What a proposal is made against, as `rev` and the disk have it: one digest
 * of what that commit holds of the files the script and the checks were
 * worked out from, and one of each installed file, null where there is none.
 */
export async function proposedAgainst(
  exec: Exec,
  root: string,
  rev: string | undefined,
  sources: { setup: readonly string[]; checks: readonly string[] },
): Promise<DoctorProposal["against"]> {
  const manifest = await probeManifest(exec, root, rev, sources.setup);
  const digests = await sourceDigests(exec, root, rev, sources.checks);
  // The mode and type of each too, which neither of the two holds: a script
  // that lost its executable bit has the same content.
  const all = [...new Set([...sources.setup, ...sources.checks])].sort();
  const entries =
    rev === undefined || all.length === 0
      ? { code: 0, stdout: "", stderr: "" }
      : await exec.exec(
          "git",
          [
            "--literal-pathspecs",
            "ls-tree",
            "-z",
            "--full-tree",
            rev,
            "--",
            ...all,
          ],
          { cwd: root },
        );
  if (entries.code !== 0)
    throw new Error(`git ls-tree ${rev} failed: ${entries.stderr.trim()}`);
  return {
    sources: createHash("sha256")
      .update(
        JSON.stringify([
          await fingerprint(exec, root, manifest),
          Object.entries(digests).sort(),
          entries.stdout,
        ]),
      )
      .digest("hex"),
    setup: sha(setupFile(root)),
    checks: sha(checksFile(root)),
  };
}

/**
 * Throws when the installed file `which` is not the one of `against`: for
 * right before it is replaced, with nothing awaited after.
 */
export function assertDestination(
  root: string,
  against: DoctorProposal["against"],
  which: "setup" | "checks",
): void {
  const [file, name] =
    which === "setup"
      ? [setupFile(root), "the installed setup script (.orca/setup)"]
      : [checksFile(root), "the installed checks (.orca/checks.json)"];
  if (sha(file) !== against[which])
    throw new Error(`${name} changed while the proposal was installed`);
}

/**
 * What changed since `proposal` was shown, in words for the user: undefined
 * when the files it was made from and the installed files are as they were.
 */
export async function proposalOutdated(
  exec: Exec,
  root: string,
  proposal: DoctorProposal,
  /** The commit to compare at, for whoever goes on from that very one; else the main branch now. */
  at?: string,
): Promise<string | undefined> {
  const rev = at ?? (await resolveTrunk(exec, root, proposal.trunk));
  const now = await proposedAgainst(exec, root, rev, {
    setup: proposal.setup?.sources ?? proposal.kept ?? [],
    checks: proposal.checks.sources,
  });
  const changed = [
    ...(now.sources === proposal.against.sources
      ? []
      : ["the files it was made from changed on the main branch"]),
    ...(now.setup === proposal.against.setup
      ? []
      : ["the installed setup script (.orca/setup) changed"]),
    ...(now.checks === proposal.against.checks
      ? []
      : ["the installed checks (.orca/checks.json) changed"]),
  ];
  return changed.length ? changed.join(", and ") : undefined;
}
