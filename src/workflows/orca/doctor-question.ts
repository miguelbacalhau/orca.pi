import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { Exec } from "../../core/execution/api.ts";
import {
  fingerprint,
  probeManifest,
  resolveTrunk,
  setupFile,
} from "../../core/provision/api.ts";
import { checksFile, repoCheckSchema, sourceDigests } from "./checks.ts";
import { atomicText, type Repository } from "./store.ts";

/**
 * What the doctor asks the user in the chat, as a record of the repository:
 * what it could not work out (`open`), or the setup script and the checks it
 * proved and would install (`proposal`). The record is the question: it is
 * asked again from it, a reply is checked against its id, and an install
 * takes the script and the checks from it and from nowhere else, so what is
 * installed is what was shown. One waits per repository; a newer pass
 * replaces it.
 */

/** The version of the record: one of another is not read, and waits for nobody. */
export const DOCTOR_QUESTION_VERSION = 1;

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
      setup: Type.Object(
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

/** Where the question of the repository stored at `repo` is kept. */
export function doctorQuestionFile(repo: Repository): string {
  return path.join(repo.storage, "doctor", "question.json");
}

/** The question that waits; undefined when none does, or the record is not one this Orca reads. */
export function readDoctorQuestion(
  repo: Repository,
): DoctorQuestion | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(doctorQuestionFile(repo), "utf8"));
  } catch {
    return undefined;
  }
  return Check(doctorQuestionSchema, value) ? value : undefined;
}

/** Has `question` wait, in the place of whatever did. */
export function writeDoctorQuestion(
  repo: Repository,
  question: DoctorQuestion,
): void {
  if (!Check(doctorQuestionSchema, question))
    throw new Error("Invalid doctor question");
  atomicText(
    doctorQuestionFile(repo),
    `${JSON.stringify(question, null, 2)}\n`,
  );
}

/**
 * Question `id` waits no more. False when it is not the one that waits: a
 * newer pass, here or in another Pi, replaced it, and that one stays.
 */
export function withdrawDoctorQuestion(repo: Repository, id: string): boolean {
  if (readDoctorQuestion(repo)?.id !== id) return false;
  fs.rmSync(doctorQuestionFile(repo), { force: true });
  return true;
}

const sha = (file: string): string | null => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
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
  return {
    sources: createHash("sha256")
      .update(
        JSON.stringify([
          await fingerprint(exec, root, manifest),
          Object.entries(digests).sort(),
        ]),
      )
      .digest("hex"),
    setup: sha(setupFile(root)),
    checks: sha(checksFile(root)),
  };
}

/**
 * What changed since `proposal` was shown, in words for the user: undefined
 * when the files it was made from and the installed files are as they were.
 */
export async function proposalOutdated(
  exec: Exec,
  root: string,
  proposal: DoctorProposal,
): Promise<string | undefined> {
  const rev = await resolveTrunk(exec, root, proposal.trunk);
  const now = await proposedAgainst(exec, root, rev, {
    setup: proposal.setup.sources,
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
