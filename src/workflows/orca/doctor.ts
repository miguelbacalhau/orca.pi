import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { inspectionTools } from "../../agents/instructions.ts";
import { ask, askedNow, withdraw } from "../../core/answers/api.ts";
import {
  type Exec,
  ExecutionScope,
  scopedExec,
  withExecutionScope,
} from "../../core/execution/api.ts";
import { visibleText } from "../../core/layout/api.ts";
import { announce, errorMessage } from "../../core/notice/api.ts";
import {
  type CheckProof,
  candidateBody,
  checkInputs,
  countSecrets,
  installSetup,
  parseHeader,
  proven,
  resolveTrunk,
  restampSetup,
  type SetupStatus,
  scriptChange,
  setupFile,
  sourcePaths,
  splitSetup,
  type Verification,
  verified,
  verifySetup,
} from "../../core/provision/api.ts";
import { locateRepo, readSnapshot } from "../../core/worktree/api.ts";
import { spawnChoice } from "../../session/agents/api.ts";
import type { Seen } from "../../session/origin/api.ts";
import {
  hasCommit,
  runningVersion,
  versionSays,
} from "../../session/version/api.ts";
import { type DocumentData, ORCA_DOCUMENT, postDocument } from "./approval.ts";
import { DOCTOR, endTurn, takeCheckSlot } from "./check-slot.ts";
import {
  type ChecksFile,
  type ChecksRead,
  type ChecksStatus,
  checkLine,
  checksFile,
  checksReadiness,
  checksRecord,
  checksSnapshot,
  checksStatus,
  countChecks,
  installChecks,
  lacksPhaseCheck,
  parseChecks,
  pathsRefusal,
  type RepoCheck,
  readChecks,
  sameChecks,
} from "./checks.ts";
import { resolveModels } from "./config.ts";
import { repoCheckSchema, validate } from "./contracts.ts";
import {
  checksCarried,
  editsForAgent,
  type HandEdits,
  lineDiff,
  linesCarried,
  readHandEdits,
  undoneBy,
} from "./doctor-edits.ts";
import { fixOf, isDoctorMark, objectiveOf } from "./doctor-fix.ts";
import {
  assertDestination,
  DOCTOR_QUESTION_VERSION,
  type DoctorProposal,
  type DoctorQuestion,
  digestOf,
  identified,
  type NewDoctorQuestion,
  proposalOutdated,
  proposedAgainst,
  readDoctorQuestion,
  withdrawDoctorQuestion,
  writeDoctorQuestion,
} from "./doctor-question.ts";
import {
  describeItem,
  doctorReport,
  failedAgain,
  failedPass,
  installedSays,
  type KeptFacts,
  keptSays,
  lookItem,
  lookList,
  NOTHING_TO_SET_UP,
  nothingProposed,
  type Said,
  testedOn,
  undoneSays,
  unlikeSays,
  verificationSays,
} from "./doctor-words.ts";
import { type Board, healthPlace, readBoard } from "./health-board.ts";
import { liveIssues, readLiveFacts } from "./health-live.ts";
import { HEALTH_NOTICE } from "./health-runner.ts";
import { decide, reopen } from "./health-store.ts";
import type { HealthItem, HealthListing } from "./health-view.ts";
import {
  holds,
  type Installed,
  type InstalledFile,
  installedFile,
  installedSetup,
  keepReplaced,
  ownSetup,
  pruneReplaced,
  recordInstalled,
  setupRecord,
  textOf,
} from "./installed.ts";
import type { Objective } from "./objective.ts";
import { asQuestion } from "./objective-questions.ts";
import { refusal, refusals, SETUP_HELD } from "./refusals.ts";
import type { StageRunner } from "./stage-runner.ts";
import { atomicText, type Repository, repository } from "./store.ts";

/** The doctor agent's structured answer. */
export const doctorSchema = Type.Object(
  {
    outcome: Type.Union([
      Type.Literal("derived"),
      Type.Literal("needs-nothing"),
      Type.Literal("undetermined"),
    ]),
    candidate: Type.String(),
    check: Type.Union([Type.String(), Type.Null()]),
    sources: Type.Array(Type.String({ pattern: "^\\S+$" })),
    /** The repository's checks, proven by the controller after the candidate. */
    checks: Type.Array(repoCheckSchema),
    /** Repository paths the checks were derived from: their drift provenance. */
    checkSources: Type.Array(Type.String({ pattern: "^\\S+$" })),
    report: Type.Object(
      {
        whatItDoes: Type.String(),
        excluded: Type.String(),
        warmCost: Type.String(),
        concurrency: Type.String(),
        secretsExpected: Type.String(),
        openQuestions: Type.String(),
        /** What each check covers, and each one left out and why. */
        checks: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type DoctorAnswer = Static<typeof doctorSchema>;

/** Verification failures the loop sends back for revision before it stops. */
export const REPAIR_ROUNDS = 2;

/** A check the pass could not prove, and why, in words the report shows. */
export interface LeftOut {
  check: RepoCheck;
  why: string;
}

/**
 * What one deep pass produced. Nothing of it is installed: `.orca/setup` and
 * `.orca/checks.json` hold what they held, but for the provenance of what was
 * proven to be right as it is (`kept`, `checksKept`).
 */
export interface Diagnosis {
  answer: DoctorAnswer;
  /**
   * The installed script as it lies there now, which was proven and is kept:
   * the answer's candidate is used for nothing, and `verification` is of this.
   */
  kept?: string;
  /** The proven checks are the installed ones, which are kept too: there is nothing to propose. */
  checksKept?: true;
  /** The last verification; undefined when the agent was undetermined. */
  verification: Verification | undefined;
  /** How many revision requests the agent received. */
  repairs: number;
  /** The main branch the pass was made for, by name. */
  trunk: string | undefined;
  /**
   * The commit of it that the pass began at, and the only one it goes by:
   * the candidate and the checks were verified there, and the proposal says
   * what it was made from there, wherever the branch went meanwhile.
   */
  commit: string | undefined;
  /** The last answer's checks this code proved, in its order. */
  proven: RepoCheck[];
  /** The last answer's checks it could not prove: red, too slow, or dirtying. */
  leftOut: LeftOut[];
  /**
   * The proven checks whose `paths` were refused (`refusedPaths`). Each is in
   * `proven` without them, so it runs in every final acceptance.
   */
  alwaysRun: LeftOut[];
  /**
   * The files the proposal was made from that the checkout the agent read
   * has otherwise than `commit`, where it was tested; absent when none.
   */
  unlike?: Unlike;
}

/** How the checkout the doctor's agent read differs from the commit that was tested. */
export interface Unlike {
  /** The checkout, by its directory's name. */
  checkout: string;
  files: string[];
  /** It is at the tested commit, and these are changes nobody committed. */
  uncommitted: boolean;
}

/**
 * `Unlike` of the checkout at `cwd` against `commit`, over `sources`: the
 * agent reads files as they lie there, changed or of another branch, and
 * the test runs on the commit. Undefined when they are the same there.
 */
async function unlikeTested(
  exec: Exec,
  cwd: string,
  commit: string | undefined,
  sources: readonly string[],
): Promise<Unlike | undefined> {
  if (commit === undefined || sources.length === 0) return undefined;
  const lines = async (args: string[]) => {
    const result = await exec.exec(
      "git",
      ["--literal-pathspecs", ...args, "--", ...sources],
      { cwd },
    );
    return result.code === 0
      ? result.stdout.split("\n").filter((line) => line !== "")
      : [];
  };
  const files = [
    ...new Set([
      ...(await lines(["diff", "--name-only", commit])),
      ...(await lines(["ls-files", "--others", "--exclude-standard"])),
    ]),
  ].sort();
  if (files.length === 0) return undefined;
  return {
    checkout: path.basename(cwd),
    files,
    uncommitted: (await commitOf(exec, cwd, "HEAD")) === commit,
  };
}

/** Why a proof does not prove its check; undefined when it does. */
export function unproven(
  check: RepoCheck,
  proof: CheckProof | undefined,
): string | undefined {
  if (proof === undefined) return "did not run: the setup script failed first";
  if (proof.timedOut) return `took longer than its limit of ${check.timeout} s`;
  if (proof.rc !== 0)
    return `failed on the main branch (exit code ${proof.rc})`;
  if (!proof.clean)
    return `left changed files behind: ${proof.dirty.join(", ") || "files git tracks"}`;
  return proven(proof) ? undefined : "could not be shown to pass";
}

/** Why a later entry of an id is left out; it has no proof of its own. */
const REPEATS = "has the same name as an earlier check";

/** The first entry of each id: the one that is validated, run and proven. */
function distinct(checks: readonly RepoCheck[]): RepoCheck[] {
  const seen = new Set<string>();
  return checks.filter((check) => !seen.has(check.id) && seen.add(check.id));
}

/**
 * What is wrong with the paths of `checks` (`distinct`), by check id, before
 * anything runs: paths that cannot be (`pathsRefusal`, a phase check's among
 * them), and those whose inputs the trunk does not give, by which no check
 * could ever be left out. The reason is git's own answer: a path that the
 * trunk does not hold and a git that failed are told apart by it. Paths that
 * pass are what the agent found the check to read: nothing verifies that the
 * list is complete.
 */
export async function refusedPaths(
  exec: Exec,
  root: string,
  trunk: string | undefined,
  checks: readonly RepoCheck[],
): Promise<Map<string, string>> {
  const refused = new Map<string, string>();
  for (const check of checks) {
    if (check.paths === undefined) continue;
    const refusal = pathsRefusal(check);
    if (refusal !== undefined) refused.set(check.id, refusal);
    else if (trunk !== undefined)
      await checkInputs(exec, root, trunk, check.paths).catch((error) =>
        refused.set(
          check.id,
          `could not be read on the main branch: ${errorMessage(error)}`,
        ),
      );
  }
  return refused;
}

/**
 * Splits an answer's checks by the verification's proofs. A repeated id
 * keeps its first entry; the later ones are left out unrun. A proven check
 * whose paths are refused is in `proven` without them, and named in
 * `alwaysRun`: no refused path leaves here in `proven`.
 */
export function sortChecks(
  checks: readonly RepoCheck[],
  verification: Verification | undefined,
  refused: ReadonlyMap<string, string> = new Map(),
): { proven: RepoCheck[]; leftOut: LeftOut[]; alwaysRun: LeftOut[] } {
  const result: ReturnType<typeof sortChecks> = {
    proven: [],
    leftOut: [],
    alwaysRun: [],
  };
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) {
      result.leftOut.push({ check, why: REPEATS });
      continue;
    }
    seen.add(check.id);
    const proof = verification?.checks.find((p) => p.id === check.id);
    const why = unproven(check, proof);
    if (why !== undefined) {
      result.leftOut.push({ check, why });
      continue;
    }
    const refusal = refused.get(check.id);
    const { paths: _paths, ...plain } = check;
    result.proven.push(refusal === undefined ? check : plain);
    if (refusal !== undefined) result.alwaysRun.push({ check, why: refusal });
  }
  return result;
}

/**
 * What the user replied to, for a reply that only makes sense beside it
 * ("the second option", "without the last command"): the questions the pass
 * before asked, or the script and the checks it proposed.
 */
export type Answered =
  | { questions: string }
  | { setup?: string; checks: readonly RepoCheck[] };

export interface DeriveOptions {
  agent: StageRunner;
  exec: Exec;
  /** The user's answer to a previous pass's open questions. */
  answer?: string;
  /** What that answer was given to: the pass's questions, or what it proposed. */
  answers?: Answered;
  /** What a health validator confirmed to be wrong with what is installed. */
  problem?: KnownProblem;
  /** Live scopes the session stops and drains on switch or shutdown. */
  scopes?: Set<ExecutionScope>;
  signal?: AbortSignal;
  /** Wall-clock cap per verification run; the envelope's default otherwise. */
  timeoutMs?: number;
  /** What it refuses with while another one holds the setup. */
  refusal: string;
  /** Hears that the pass began: until then another one may hold the setup. */
  begun?(): void;
  /** Hears that the installed script was proven and is kept, after that is written. */
  kept?(facts: KeptFacts): void;
  /** Throws once the session that asked has ended: the pass then begins and writes nothing. */
  live?(): void;
}

/** One line of a command, as two lines of it are compared. */
const oneLine = (command: string): string =>
  command.replace(/\s+/g, " ").trim();

/**
 * What tells whether the installed script still works: the command its
 * header says it was tested with, or the checks that run after each phase
 * where it names none that can be read. A final check is run by neither, so
 * a recorded command that is one is passed over. Undefined when nothing does.
 */
function proofOfInstalled(
  script: string,
  installed: ChecksRead,
): { check: string } | { checks: RepoCheck[] } | undefined {
  const checks = installed.state === "valid" ? installed.file.checks : [];
  // Its head alone: a command in the body is no record.
  const recorded = recordedCheck(parseHeader(splitSetup(script).head).verified);
  if (
    recorded !== undefined &&
    !checks.some(
      ({ gate, run }) => gate === "final" && oneLine(run) === oneLine(recorded),
    )
  )
    return { check: recorded };
  const phase = checks.filter((check) => check.gate === "phase");
  return phase.length ? { checks: phase } : undefined;
}

/** What a revision or a pass is told of a verification. */
const evidenceOf = (verification: Verification) => ({
  rc: verification.rc,
  checkRc: verification.checkRc ?? null,
  clean: verification.clean,
  dirty: verification.dirty,
  seconds: verification.seconds,
  tail: verification.tail,
  secrets: verification.secrets,
});

/** What it is told of each check that was not proven. */
const failingOf = (
  leftOut: readonly LeftOut[],
  verification: Verification | undefined,
) =>
  leftOut.map(({ check, why }) => {
    // The proof under a repeated id is the first entry's.
    const proof =
      why === REPEATS
        ? undefined
        : verification?.checks.find((p) => p.id === check.id);
    return {
      id: check.id,
      why,
      ...(proof
        ? {
            rc: proof.rc,
            seconds: proof.seconds,
            dirty: proof.dirty,
            tail: proof.tail,
          }
        : {}),
    };
  });

/**
 * Throws once the installed file `which` is not `text` any more, to the byte:
 * what was proven is not what lies there. For right before a write, with
 * nothing between the two. A file that is `only` read may be a link.
 */
function assertStill(
  root: string,
  which: InstalledFile,
  text: string | null,
  only?: "read",
): void {
  const [file, name] =
    which === "setup"
      ? [setupFile(root), "setup script (.orca/setup)"]
      : [checksFile(root), "checks file (.orca/checks.json)"];
  if (
    text === null || only === "read"
      ? textOf(file) !== text
      : !holds(file, text)
  )
    throw new Error(
      `The installed ${name} changed while Orca tested it, so nothing more was written. /health setup starts again from what is there now.`,
    );
}

/** The checkout the doctor reads: the one on the trunk branch, else the default, else the session's. */
async function trunkWorktree(
  exec: Exec,
  ctx: ExtensionContext,
  trunk: string | undefined,
): Promise<string> {
  // A read of its own: the doctor only looks, so the session's read model
  // is not its to refresh.
  const snapshot = await readSnapshot(exec, ctx.cwd);
  return (
    snapshot?.entries.find((entry) => entry.branch === trunk)?.path ??
    snapshot?.default ??
    ctx.cwd
  );
}

/**
 * The deep pass. An installed script that is only out of date, or that nobody
 * stamped, is proven first, as it is: one that still works is kept to the
 * byte, with new provenance, and only what the checks lack is left to the
 * agent. Undefined when that is nothing. A pass that was given a problem or
 * the user's answer, or whose script is current, is asked for another
 * script, and goes to the agent at once.
 *
 * The doctor agent reads the trunk worktree and proposes a
 * provisioning candidate and the repository's checks; this code proves
 * both with `verifySetup` — each check in the provisioned throwaway
 * worktree, green, within its timeout, the tree left clean, stdin closed —
 * and sends any failure back as a revision request, at most
 * `REPAIR_ROUNDS` times. Checks still unproven after that are left out and
 * named. A final check's `paths` are the agent's finding and are only
 * validated (`refusedPaths`): refused ones go back the same way, and those
 * still refused after that are dropped, so that the check runs every time.
 * The agent never executes anything, so the verification in the result is
 * our evidence, not its report. Installs nothing: what it writes of either
 * file is the provenance of a content that stays (`restampSetup`).
 */
export async function deriveSetup(
  ctx: ExtensionContext,
  repo: Repository,
  options: DeriveOptions,
): Promise<Diagnosis | undefined> {
  options.live?.();
  const owner = ownSetup(repo, options.refusal);
  const scope = new ExecutionScope(options.signal);
  options.scopes?.add(scope);
  /** For right before a write: a pass that was stopped, or whose session ended, makes none. */
  const going = () => {
    options.live?.();
    scope.assertOpen();
  };
  try {
    options.begun?.();
    const exec: Exec = { exec: scopedExec(scope) };
    const trunk = await resolveTrunk(options.exec, repo.root);
    // Once: a branch that moves under the pass changes nothing of it.
    const commit = await commitOf(options.exec, repo.root, trunk);
    const cwd = await trunkWorktree(options.exec, ctx, trunk);
    const current = textOf(setupFile(repo.root));
    const status = await installedSetup(options.exec, repo.root, commit);
    // One read: what is proven is what the file is held to before a write.
    const { read: installed, text: checksText } = checksSnapshot(repo.root);
    const writable =
      checksText !== null && holds(checksFile(repo.root), checksText);
    /**
     * Proves a script and the checks beside it at the pass's one commit: those
     * of each phase first, as a build runs them, with nothing there yet that a
     * final one makes.
     */
    const prove = (
      script: string,
      check: string | null,
      checks: readonly RepoCheck[],
    ): Promise<Verification> =>
      verifySetup(exec, repo.root, script, {
        check,
        checks: [
          ...checks.filter(({ gate }) => gate === "phase"),
          ...checks.filter(({ gate }) => gate === "final"),
        ].map(({ id, run, timeout }) => ({
          id,
          run,
          timeoutMs: timeout * 1000,
        })),
        turn: async () => {
          const release = await takeCheckSlot(
            repo,
            DOCTOR,
            scope.signal,
            (whose) =>
              ctx.ui.notify(
                `Working out the setup waits for the checks of ${whose} to finish`,
                "info",
              ),
          );
          const checks = new ExecutionScope();
          return { scope: checks, end: () => endTurn(checks, release) };
        },
        trunk: commit,
        signal: scope.signal,
        timeoutMs: options.timeoutMs,
      });

    let kept: string | undefined;
    let failure: object | undefined;
    const proof =
      (status.state === "drifted" || status.state === "unstamped") &&
      current !== null &&
      // A link, or bytes that are no text, cannot be written again as they are.
      holds(setupFile(repo.root), current) &&
      !options.answer &&
      !options.problem
        ? proofOfInstalled(current, installed)
        : undefined;
    if (proof && current !== null) {
      const check = "check" in proof ? proof.check : null;
      const checks = "checks" in proof ? proof.checks : [];
      const verification = await prove(current, check, checks);
      const { leftOut } = sortChecks(checks, verification);
      if (verified(verification) && leftOut.length === 0) {
        // All that tells the user's edits stays: only the stamp is another.
        const known = setupRecord(repo.root, current);
        await recordInstalled(
          repo.root,
          "setup",
          (text) => {
            kept = text;
            return { ...known, stamped: text };
          },
          (placing) =>
            restampSetup(options.exec, repo.root, current, {
              sources: sourcePaths(
                parseHeader(splitSetup(current).head).derivedFrom,
              ),
              verified: verifiedRecord(verification, check),
              trunk: commit,
              before: (text) => {
                going();
                placing(text);
                assertStill(repo.root, "setup", current);
                // They are the proof only where no command was recorded.
                if ("checks" in proof)
                  assertStill(repo.root, "checks", checksText, "read");
              },
            }),
        );
        const state = await checksStatus(options.exec, repo.root, commit);
        const over = state.state === "current" && !lacksPhaseCheck(state);
        options.kept?.({ seconds: verification.seconds, check, over });
        if (over) return undefined;
      } else
        failure = {
          check,
          failingChecks: failingOf(leftOut, verification),
          verification: evidenceOf(verification),
        };
    }
    // Resolved once: every revision of this derivation runs on the same row.
    const row = spawnChoice(resolveModels(ctx, repo).tools.setup);
    const task = {
      repositoryRoot: repo.root,
      trunk: trunk ?? null,
      worktree: cwd,
      currentSetup: kept ?? current,
      status:
        kept === undefined
          ? status
          : await installedSetup(options.exec, repo.root, commit),
      currentChecks:
        installed.state === "valid"
          ? installed.file.checks
          : installed.state === "invalid"
            ? `invalid: ${installed.reason}`
            : null,
      handEdits: editsForAgent(
        readHandEdits(repo.root, kept ?? current, installed),
      ),
      secrets: describeSecrets(countSecrets(repo.root)),
      // The installed script was just proven, or just failed: ours, not a report.
      ...(kept === undefined ? {} : { setupKept: true }),
      ...(failure ? { setupFailure: failure } : {}),
      ...(options.answer ? { userAnswer: options.answer } : {}),
      // What the pass before wrote: data, which the answer speaks of.
      ...(options.answer && options.answers
        ? { userAnswered: options.answers }
        : {}),
      // A model wrote it: data for the agent to check, like every source.
      ...(options.problem ? { knownProblem: options.problem } : {}),
    };
    let revision: unknown;
    let verification: Verification | undefined;
    for (let repairs = 0; ; repairs++) {
      scope.assertOpen();
      const prompt = JSON.stringify(
        revision === undefined ? task : { ...task, revision },
      );
      const answer = validate(
        doctorSchema,
        await scope.run("doctor-agent", () =>
          withExecutionScope(scope, () =>
            options.agent({
              stage: "setup",
              schema: doctorSchema,
              prompt,
              options: {
                prompt,
                cwd,
                ...row,
                tools: [...inspectionTools],
                noExtensions: true,
                approve: true,
              },
            }),
          ),
        ),
        "answer of the setup agent",
      );
      if (
        answer.outcome === "undetermined" ||
        (kept === undefined && answer.candidate.trim() === "")
      )
        return {
          answer: { ...answer, outcome: "undetermined" },
          ...(kept === undefined ? {} : { kept }),
          verification: undefined,
          repairs,
          trunk,
          commit,
          proven: [],
          leftOut: [],
          alwaysRun: [],
        };
      const first = distinct(answer.checks);
      const refused = await refusedPaths(exec, repo.root, commit, first);
      scope.assertOpen();
      verification = await prove(
        kept ?? answer.candidate,
        kept === undefined ? answer.check : null,
        first,
      );
      const sorted = sortChecks(answer.checks, verification, refused);
      if (
        (verified(verification) &&
          sorted.leftOut.length === 0 &&
          sorted.alwaysRun.length === 0) ||
        repairs === REPAIR_ROUNDS ||
        // The kept script is not the agent's to repair.
        (kept !== undefined && !verified(verification))
      ) {
        const unlike = await unlikeTested(options.exec, cwd, commit, [
          ...new Set([
            ...(kept === undefined ? answer.sources : []),
            ...answer.checkSources,
          ]),
        ]);
        const same =
          kept !== undefined &&
          verified(verification) &&
          installed.state === "valid" &&
          writable &&
          // One that was left out ran too, and may have made what these need.
          sorted.leftOut.length === 0 &&
          sameChecks(installed.file.checks, sorted.proven);
        if (same) {
          const { file } = installed;
          const known = checksRecord(repo.root, file);
          await recordInstalled(
            repo.root,
            "checks",
            (text) => ({ ...known, stamped: text }),
            (placing, placed) =>
              installChecks(options.exec, repo.root, file.checks, {
                placed,
                sources: answer.checkSources,
                trunk: commit,
                before: (text) => {
                  going();
                  placing(text);
                  assertStill(repo.root, "setup", kept ?? null);
                  assertStill(repo.root, "checks", checksText);
                },
              }),
          );
        }
        return {
          answer,
          ...(kept === undefined ? {} : { kept }),
          ...(same ? { checksKept: true as const } : {}),
          verification,
          repairs,
          trunk,
          commit,
          ...sorted,
          ...(unlike ? { unlike } : {}),
        };
      }
      const failed = !verified(verification) || sorted.leftOut.length > 0;
      revision = {
        instruction: [
          ...(failed
            ? [
                `${kept === undefined ? "Your candidate or some" : "Some"} of your checks failed verification in a throwaway worktree. Revise what this evidence shows to be wrong, or answer undetermined and explain in the report why the sources disagree with the repository. A check that is red on the trunk itself cannot gate anything: drop it and name it in report.checks.`,
              ]
            : []),
          ...(sorted.alwaysRun.length
            ? [
                `${failed ? "A" : `${kept === undefined ? "Your candidate and your" : "Your"} checks passed verification in a throwaway worktree, but a`} check in refusedPaths has paths that were refused before anything ran; the check itself is proven. Correct its paths by the reason given, or give it none, and it runs every time.`,
              ]
            : []),
        ].join(" "),
        previousCandidate: answer.candidate,
        previousCheck: answer.check,
        previousChecks: answer.checks,
        failingChecks: failingOf(sorted.leftOut, verification),
        refusedPaths: sorted.alwaysRun.map(({ check, why }) => ({
          id: check.id,
          paths: check.paths,
          why,
        })),
        verification: evidenceOf(verification),
        repairRoundsLeft: REPAIR_ROUNDS - repairs - 1,
      };
    }
  } finally {
    scope.close();
    await scope.drain();
    owner.release();
    options.scopes?.delete(scope);
  }
}

/** `absent`, `empty`, or `N files`: the secrets tree in one fact, as the doctor's agent is told. */
export function describeSecrets(count: number | undefined): string {
  if (count === undefined) return "absent";
  if (count === 0) return "empty";
  return `${count} file${count === 1 ? "" : "s"}`;
}

/** The setup script's half of the readiness line; anything but `current` warns. */
function setupReadiness(status: SetupStatus): string {
  switch (status.state) {
    case "current": {
      const date = testedOn(status.header.verified);
      const day = date === undefined ? "at an unknown date" : date;
      return `Worktree setup: up to date (${
        status.edited
          ? `edited by hand since it was tested${date === undefined ? "" : ` on ${date}`}`
          : `tested ${day}${status.edited === undefined ? ", maybe edited since" : ""}`
      })`;
    }
    case "absent":
      return "Worktree setup: no setup script yet, so new worktrees get only the files git tracks";
    case "unstamped":
      return "Worktree setup: the script was edited by hand, so nobody knows whether it is up to date";
    case "drifted":
      return `Worktree setup: may be out of date, ${status.changed.length} file${status.changed.length === 1 ? "" : "s"} it was made from changed`;
  }
}

/**
 * The readiness line the research result carries, of both `.orca/setup` and
 * `.orca/checks.json`. Either one missing, edited by hand, unreadable or out
 * of date warns and points at `/health status`; it never blocks.
 */
export function readinessLine(
  setup: SetupStatus,
  checks: ChecksStatus,
): string {
  const warn =
    setup.state !== "current" ||
    checks.state !== "current" ||
    lacksPhaseCheck(checks);
  const line = `${setupReadiness(setup)} · ${checksReadiness(checks)}`;
  return warn ? `! ${line}. /health status says what to do.` : line;
}

/** `readinessLine` for the repository at `root`; never throws, since it only informs. */
export async function readinessSummary(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<string> {
  try {
    return readinessLine(
      await installedSetup(exec, root, trunk),
      await checksStatus(exec, root, trunk),
    );
  } catch (error) {
    return `! Could not read whether the repository is set up: ${errorMessage(error)}`;
  }
}

function fence(language: string, body: string): string {
  const ticks = body.includes("```") ? "````" : "```";
  return `${ticks}${language}\n${body.replace(/\n$/, "")}\n${ticks}`;
}

/** What the agent's report leaves open; undefined when it only says that nothing is. */
function openQuestions(answer: DoctorAnswer): string | undefined {
  const text = answer.report.openQuestions.trim();
  return /^(none|nothing|no open questions|n\/a|-)?\.?$/i.test(text)
    ? undefined
    : text;
}

/** The report sections, "What it excluded" first. */
function reportSections(answer: DoctorAnswer): string {
  const r = answer.report;
  return [
    ["What it leaves out, and why", r.excluded],
    ["What it does", r.whatItDoes],
    ["What a second run costs", r.warmCost],
    ["What two worktrees share", r.concurrency],
    ["Secrets it expects", r.secretsExpected],
    ["What it could not work out", r.openQuestions],
    ["Checks, and the ones left out", r.checks],
  ]
    .map(([title, body]) => `### ${title}\n\n${body.trim() || "Nothing."}`)
    .join("\n\n");
}

/**
 * The checks section: the ones that passed, as a diff against the installed
 * file's when there is one, with what their `paths` are worth when one has
 * any, then each check left out and why.
 */
function renderChecks(
  diagnosis: Diagnosis,
  installed: ChecksFile | null,
): string {
  const { answer, proven, leftOut, alwaysRun } = diagnosis;
  const lines = (checks: readonly RepoCheck[]) =>
    checks.map(checkLine).join("\n");
  const list = proven.length
    ? installed === null
      ? fence("text", lines(proven))
      : fence("diff", lineDiff(lines(installed.checks), lines(proven)))
    : "None passed, so no checks are offered.";
  const left = leftOut.length
    ? leftOut
        .map(({ check, why }) => `- \`${check.id}\` (\`${check.run}\`): ${why}`)
        .join("\n")
    : "None.";
  const reviewed = proven.some((check) => check.paths !== undefined)
    ? "\n\nThe files a check `reads` are what the setup agent found it to read. Orca has not verified that the list is complete. At the end of a build, such a check is skipped when neither those files nor a fixed list of root manifests, lockfiles, task runner files and toolchain pins, and `.github/workflows`, changed."
    : "";
  return [
    `## Checks: ${proven.length ? `${countChecks(proven)} passed` : "none passed"}`,
    `**Made from:** ${answer.checkSources.join(", ") || "no file in particular"}`,
    `### Checks${installed === null || !proven.length ? "" : " (changes against the installed .orca/checks.json)"}\n\n${list}${reviewed}`,
    `### Left out, and why\n\n${left}`,
    ...(alwaysRun.length
      ? [
          `### Run at the end of every build: the list of files they read could not be used\n\n${alwaysRun
            .map(
              ({ check, why }) =>
                `- \`${check.id}\` (\`${(check.paths ?? []).join("`, `")}\`): ${why}`,
            )
            .join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}

/** How one check did in the throwaway worktree, as its heading says it. */
function proofSays(proof: CheckProof): string {
  if (proof.timedOut) return `stopped after ${proof.seconds} s, its limit`;
  if (proof.rc !== 0)
    return `failed with exit code ${proof.rc} after ${proof.seconds} s`;
  return `passed in ${proof.seconds} s${proof.clean ? "" : ", but left changed files behind"}`;
}

/**
 * The proposal's summary and full document. The candidate is shown
 * verbatim, as a diff of what takes the place of an installed one; the
 * checks likewise against the installed `.orca/checks.json`. What of the
 * user's own `edits` it would undo comes before everything else.
 */
export function renderDiagnosis(
  diagnosis: Diagnosis,
  current: string | null,
  installedChecks: ChecksFile | null = null,
  edits: HandEdits = {},
): { summary: string; details: string } {
  const { answer, verification } = diagnosis;
  const undone =
    answer.outcome === "undetermined"
      ? []
      : undoneSays(
          undoneBy(
            edits,
            current,
            installedChecks?.checks ?? null,
            diagnosis.kept === undefined ? answer.candidate : null,
            diagnosis.proven,
          ),
        );
  const change =
    current === null ? null : scriptChange(current, answer.candidate);
  const candidate =
    change === null
      ? fence("bash", answer.candidate)
      : fence("diff", lineDiff(change.before, change.after));
  const evidence = verification
    ? `**Tested in a throwaway worktree:** ${verificationSays(verification, answer.check)}${diagnosis.repairs ? ` This was after ${diagnosis.repairs} repair${diagnosis.repairs === 1 ? "" : "s"}.` : ""}`
    : "**Tested:** no";
  const missing = openQuestions(answer);
  const unlike = diagnosis.unlike
    ? [`**Read otherwise than tested:** ${unlikeSays(diagnosis.unlike)}`]
    : [];
  const summary = [
    // Before all else: what the user would lose by a yes.
    ...undone,
    ...(diagnosis.kept === undefined
      ? [
          answer.outcome === "undetermined"
            ? "## Setup script: could not be worked out"
            : "## Setup script",
          evidence,
          `**Made from:** ${answer.sources.join(", ") || "no file in particular"}`,
          ...unlike,
          `### What it leaves out, and why\n\n${answer.report.excluded.trim() || "Nothing."}`,
          `### The script${current === null ? "" : " (changes against the installed .orca/setup)"}\n\n${candidate}`,
        ]
      : [
          "## Setup script: kept as it is",
          "It was tested again and still works, so nothing about it is proposed.",
          ...unlike,
          // What it found the script to lack is told nowhere else.
          ...(missing && answer.outcome !== "undetermined"
            ? [`### What the setup agent left open\n\n${missing}`]
            : []),
        ]),
    ...(answer.outcome === "undetermined"
      ? []
      : [renderChecks(diagnosis, installedChecks)]),
  ].join("\n\n");
  const details = [
    summary,
    reportSections(answer),
    ...(verification
      ? [
          `### What the script printed\n\n${fence("text", verification.tail || "(no output)")}`,
          ...(verification.dirty.length
            ? [
                `### Files it left changed\n\n${verification.dirty.map((line) => `- \`${line}\``).join("\n")}`,
              ]
            : []),
          ...verification.checks.map(
            (proof) =>
              `### Check \`${proof.id}\`: ${proofSays(proof)}\n\n${fence("text", proof.tail || "(no output)")}`,
          ),
        ]
      : []),
  ].join("\n\n");
  // A model, a script and the repository's files wrote most of this. It is
  // shown for approval, so nothing is dropped: a control character is drawn.
  return { summary: visibleText(summary), details: visibleText(details) };
}

/**
 * The single-line `verified:` record the header keeps. The command is there
 * as JSON, to the byte, so that a later pass tests the script with that very
 * one (`recordedCheck`).
 */
function verifiedRecord(v: Verification, check: string | null): string {
  return `rc=${v.rc} check_rc=${v.checkRc ?? "-"} seconds=${v.seconds}${check ? ` check=${JSON.stringify(check)}` : ""}`;
}

/** The command that a `verified:` line says the script was tested with; undefined when none can be read there. */
export function recordedCheck(
  verified: string | undefined,
): string | undefined {
  const text = / check=(".*")\s*$/.exec(verified ?? "")?.[1];
  if (text === undefined) return undefined;
  try {
    const check: unknown = JSON.parse(text);
    return typeof check === "string" && check.trim() !== "" ? check : undefined;
  } catch {
    return undefined;
  }
}

/** A problem a health validator confirmed of the installed setup or checks. */
export type KnownProblem = NonNullable<DoctorQuestion["problem"]>;

export interface DoctorCommandDeps {
  pi: ExtensionAPI;
  agent: StageRunner;
  scopes?: Set<ExecutionScope>;
  /** The user's home, where health keeps what is about Orca; the system's by default. */
  home?: string;
  /**
   * Creates the objective that fixes an entry, through `/obj new`'s own
   * path, and goes into it. Undefined when none was made, which it said.
   */
  create?(
    ctx: ExtensionContext,
    repo: Repository,
    idea: string,
    title: string,
  ): Promise<Pick<Objective, "key" | "title" | "branch"> | undefined>;
  /** Called when a mark or an install changed what the health list shows. */
  changed?(): void;
  /**
   * Throws once the session that runs the command has ended: a mark is the
   * last word about its item, and no command of a session that is gone may
   * have it over what its successor recorded since.
   */
  live?(): void;
  /** Whether this session's chat can show a question; a hosted one's cannot. */
  asks?(): boolean;
  /**
   * Hears every line the command says, as it says it: a tool that ran the
   * command for the model answers with them.
   */
  heard?(text: string, level: Said["level"]): void;
  /**
   * Says nothing in the chat and asks nothing there: a look of the model's
   * leaves the user's chat as it was. What would be said is only `heard`.
   */
  silent?: boolean;
  /**
   * Makes no objective for an entry that one fixes, and says what to make
   * instead: a tool's, since making an objective is the hub's own tool's
   * (`hub_new`), and moves the user nowhere.
   */
  handsOn?: boolean;
}

/**
 * A line of the doctor in the chat, in health's row: an entry of health's
 * own type, since one of Orca's does not say whose it is. What it says holds a model's words and
 * a command's output, so a control character in it is drawn, never obeyed.
 */
const say = (
  deps: Pick<DoctorCommandDeps, "pi" | "heard" | "silent">,
  said: Said,
): void => {
  deps.heard?.(said.text, said.level);
  if (deps.silent) return;
  announce(
    deps.pi,
    HEALTH_NOTICE,
    visibleText(said.text),
    said.level,
    undefined,
    // The answer to a command, or what came of one: nothing of it is cut.
    { closed: visibleText(said.closed ?? said.text) },
  );
};

/** A short answer of the command, which is no row of the chat. */
const tell = (
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  text: string,
  level: "info" | "warning" | "error",
): void => {
  deps.heard?.(text, level);
  if (!deps.silent) ctx.ui.notify(text, level);
};

/** What `/orca init` and `/health` are asked for. */
export type DoctorRequest =
  /** Check the layout, show the state, and fix the first issue of the setup. */
  | { verb: "init" }
  /** Say what there is to fix. */
  | { verb: "list" }
  /** The fix of one item: `setup` and `checks` are the deep pass. */
  | { verb: "fix"; id: string }
  /** One item whole, and nothing done about it: what a tool looks at. */
  | { verb: "show"; id: string }
  /** What the user decides about one. */
  | { verb: "done" | "dismiss" | "reopen"; id: string };

/** What the user's reply to the doctor's question comes to. */
export const DOCTOR_ANSWERS = [
  "install-both",
  "install-setup",
  "install-checks",
  "again",
  "decline",
] as const;
export type DoctorReply = (typeof DOCTOR_ANSWERS)[number];

/** What a pass goes by beside the repository itself. */
type PassInput = Pick<DoctorQuestion, "problem" | "item"> & {
  /** What the user replied to the pass before: an answer, or what to change. */
  answer?: string;
  /** What that pass asked or proposed, which the reply speaks of. */
  answers?: Answered;
  /** Hears that the pass began. */
  begun?: () => void;
};

/** The commit `rev` names in `root`. */
async function commitOf(
  exec: Exec,
  root: string,
  rev: string | undefined,
): Promise<string | undefined> {
  if (rev === undefined) return undefined;
  const result = await exec.exec(
    "git",
    ["rev-parse", "-q", "--verify", `${rev}^{commit}`],
    { cwd: root },
  );
  return result.code === 0 ? result.stdout.trim() : undefined;
}

const QUESTION_ASKS = {
  open: "Reply with what you know, and Orca works it out again. Nothing is installed.",
  both: "Reply to install both, only the setup script, or only the checks, or say what to change. Nothing is installed until you do.",
  setup:
    "Reply to install it, or say what to change. Nothing is installed until you do.",
  checks:
    "Reply to install them, or say what to change. Nothing is installed until you do.",
} as const;

/** What a proposal would install. */
const proposes = (question: DoctorProposal): "both" | "setup" | "checks" =>
  question.setup === undefined
    ? "checks"
    : question.checks.proven.length
      ? "both"
      : "setup";

/** What each of them is, and which reply installs it, for the model. */
const PROPOSED = {
  both: [
    "a setup script and checks",
    "`install-both`, `install-setup` or `install-checks`, as they say",
  ],
  setup: ["a setup script", "`install-setup`"],
  checks: ["checks", "`install-checks`"],
} as const;

/** The document of `question` as the chat asks it. */
function questionEntry(question: DoctorQuestion): DocumentData {
  const asks =
    question.kind === "open"
      ? QUESTION_ASKS.open
      : QUESTION_ASKS[proposes(question)];
  return asQuestion(
    { id: question.id, title: question.document.title },
    question.document,
    asks,
    "health",
  );
}

/** What the model is told of a question the doctor put in the chat. */
function questionNote(question: DoctorQuestion): string {
  const answer =
    "Call health_answer only for a message of the user's that clearly says so, and it goes by that message, not by what you pass: it is refused unless the message was sent with the document in the chat before them. A question about it, or a yes with a condition, decides nothing: answer, and it goes on waiting.";
  if (question.kind === "open")
    return `Orca could not work out how to set up a worktree of this repository, or its checks, and its open questions are in the chat for the user (\`${question.document.title}\`). When their next message answers them, call health_answer with \`again\`: Orca then works it out again with their words. When they clearly do not want to go on, call it with \`decline\`. ${answer}`;
  const [what, reply] = PROPOSED[proposes(question)];
  return `Orca proposes ${what} for this repository, and the proposal is in the chat for the user (\`${question.document.title}\`). When their next message says to install, call health_answer with ${reply}. When they say what to change, call it with \`again\`: Orca works it out again with their words. When they clearly decline, call it with \`decline\`. ${answer}`;
}

/**
 * The doctor's question that this session's chat asks (`core/answers`): one
 * at most, and only the record's. Whoever reads the record sets it right
 * (`asksOnly`), so that none whose record is gone, replaced or out of date
 * goes on as the question before the user, in the place of another.
 */
let asked: string | undefined;

/** Has this chat ask the doctor's question `id` and no other of the doctor's; none without one. */
function asksOnly(id?: string, at?: number, tells?: string): void {
  if (asked !== undefined && asked !== id) withdraw(asked);
  asked = id;
  if (id !== undefined) ask(id, at, tells);
}

/**
 * Has `question` wait: its record first, which a later session asks again
 * from, then its document in this chat. A question that waited is replaced.
 */
function putQuestion(
  deps: DoctorCommandDeps,
  repo: Repository,
  asked: NewDoctorQuestion,
): void {
  // Its id is given here, for exactly what it shows and would install.
  const question = identified(asked);
  const before = writeDoctorQuestion(repo, question);
  if (before) withdraw(before.id);
  asksOnly();
  // One whose chat is another's shows nothing: the record waits, and the next
  // session of this repository asks from it.
  if (deps.asks?.() === false) return;
  postDocument(deps.pi, questionEntry(question));
  deps.heard?.(
    `Put before the user in the chat, where their reply answers it: ${question.document.title}`,
    "info",
  );
  // The model hears of it with the user's next message, if it still waits then.
  asksOnly(question.id, undefined, questionNote(question));
}

/**
 * Question `id` of `repo`, which waited as a pass began, waits no more: that
 * left nothing to ask. One that another pass put there since stays, here and
 * in the record.
 */
function dropQuestion(repo: Repository, id: string | undefined): void {
  if (id !== undefined) withdrawDoctorQuestion(repo, id);
  if (asked !== readDoctorQuestion(repo)?.id) asksOnly();
}

/** The entry of the chat of `ctx` with the document that asks `id`, as it shows it now. */
function askedBy(ctx: ExtensionContext, id: string) {
  return ctx.sessionManager
    .buildContextEntries()
    .findLast(
      (one) =>
        one.type === "custom" &&
        one.customType === ORCA_DOCUMENT &&
        (one.data as DocumentData | undefined)?.question === id,
    );
}

/**
 * Asks again what the doctor's record of `repo` says still waits: as a
 * session begins, and after the chat lost its entry. It is put in the chat
 * only where that does not show it. A proposal that no longer fits the
 * repository is dropped, with a line that says so. Whatever this chat asked
 * of the doctor before goes when the record is gone, another, or out of
 * date: also when there is no record at all.
 */
export async function askDoctorAgain(
  ctx: ExtensionContext,
  deps: Pick<DoctorCommandDeps, "pi" | "live">,
  repo: Repository,
): Promise<boolean> {
  const question = readDoctorQuestion(repo);
  if (!question || question.id !== asked) asksOnly();
  if (!question) return false;
  if (question.kind === "proposal") {
    const outdated = await proposalOutdated(deps.pi, repo.root, question);
    deps.live?.();
    if (outdated !== undefined) {
      asksOnly();
      if (withdrawDoctorQuestion(repo, question.id))
        say(deps, {
          level: "quiet",
          text: `The proposed setup of ${question.at.slice(0, 10)} was dropped: ${outdated} since. /health setup makes a new one.`,
        });
      return false;
    }
  }
  // Another pass, here or elsewhere, may have replaced it meanwhile.
  if (readDoctorQuestion(repo)?.id !== question.id) {
    asksOnly();
    return false;
  }
  const entry = askedBy(ctx, question.id);
  if (!entry) postDocument(deps.pi, questionEntry(question));
  // By when it was put there: beside another question the later one is asked.
  // Told again: what the model heard before went with the session that ended.
  asksOnly(
    question.id,
    (entry && Date.parse(entry.timestamp)) || undefined,
    questionNote(question),
  );
  return true;
}

/**
 * The deep pass: works out and proves `.orca/setup` and `.orca/checks.json`
 * and installs nothing. What it proved is put to the user as a question in
 * the chat (`putQuestion`), and so is what it could not work out; the command
 * ends there, and the user's reply goes on (`answerDoctor`).
 */
async function deepPass(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  repo: Repository,
  input: PassInput = {},
): Promise<void> {
  // Whoever asked read for a while: a session that ended begins nothing.
  deps.live?.();
  const waited = readDoctorQuestion(repo)?.id;
  const diagnosis = await deriveSetup(ctx, repo, {
    // A tool heard it or passed the answer on, and its row has the user's words.
    refusal: refusals.setupRuns[deps.heard || input.answer ? "model" : "user"],
    begun: () => {
      input.begun?.();
      tell(
        ctx,
        deps,
        "Orca works out the setup script and the checks. This takes a few minutes…",
        "info",
      );
    },
    agent: deps.agent,
    exec: deps.pi,
    ...(input.answer ? { answer: input.answer } : {}),
    ...(input.answers ? { answers: input.answers } : {}),
    ...(input.problem ? { problem: input.problem } : {}),
    scopes: deps.scopes,
    live: deps.live,
    kept: (facts) => {
      deps.live?.();
      say(deps, keptSays(facts));
      deps.changed?.();
    },
  });
  deps.live?.();
  if (!diagnosis) {
    // Whatever was asked of the setup before is about what was kept since.
    dropQuestion(repo, waited);
    return;
  }
  const { answer, verification } = diagnosis;
  const kept =
    diagnosis.kept === undefined
      ? undefined
      : sourcePaths(parseHeader(diagnosis.kept).derivedFrom);
  // Bound to the very commit that was read and verified.
  const against = await proposedAgainst(deps.pi, repo.root, diagnosis.commit, {
    setup: kept ?? answer.sources,
    checks: answer.checkSources,
  });
  // Nothing is awaited from here on.
  deps.live?.();
  // The checks were proven beside that very script.
  if (diagnosis.kept !== undefined)
    assertStill(repo.root, "setup", diagnosis.kept);
  const current = textOf(setupFile(repo.root));
  const installed = readChecks(repo.root);
  const rendered = renderDiagnosis(
    diagnosis,
    current,
    installed.state === "valid" ? installed.file : null,
    readHandEdits(repo.root, current, installed),
  );
  const reportFile = path.join(repo.storage, "doctor", "report.md");
  atomicText(reportFile, `${rendered.details}\n`);
  const carried = {
    ...(input.problem ? { problem: input.problem } : {}),
    ...(input.item ? { item: input.item } : {}),
  };
  const at = new Date().toISOString();
  if (answer.outcome === "undetermined") {
    const questions = visibleText(
      answer.report.openQuestions.trim() ||
        "The setup agent gave no question. Say what you run in a fresh clone before you can build.",
    );
    putQuestion(deps, repo, {
      version: DOCTOR_QUESTION_VERSION,
      at,
      kind: "open",
      document: {
        title:
          diagnosis.kept === undefined
            ? "Could not work out how to set up a worktree here"
            : "Could not work out the checks of this repository",
        summary: questions,
        details: `${questions}\n\n${rendered.details}`,
      },
      ...carried,
    });
    return;
  }
  if (verification === undefined || !verified(verification)) {
    say(
      deps,
      diagnosis.kept === undefined || verification === undefined
        ? failedPass(verification, answer.check, REPAIR_ROUNDS, reportFile)
        : failedAgain(verification, openQuestions(answer), reportFile),
    );
    return;
  }
  // The script is kept, and so are the checks, or there are none to offer.
  if (
    diagnosis.kept !== undefined &&
    (diagnosis.checksKept || diagnosis.proven.length === 0)
  ) {
    dropQuestion(repo, waited);
    say(
      deps,
      nothingProposed({
        kept: diagnosis.checksKept === true,
        builds:
          installed.state === "valid" &&
          installed.file.checks.some((check) => check.gate === "phase"),
        leftOut: diagnosis.leftOut.map(({ check }) => check.id),
        open: openQuestions(answer),
        report: reportFile,
      }),
    );
    deps.changed?.();
    return;
  }
  const withChecks = diagnosis.proven.length > 0;
  const reasons = (list: readonly LeftOut[]) =>
    list.map(({ check, why }) => ({ id: check.id, why }));
  putQuestion(deps, repo, {
    version: DOCTOR_QUESTION_VERSION,
    at,
    kind: "proposal",
    document: {
      title:
        diagnosis.kept !== undefined
          ? "Install these checks?"
          : withChecks
            ? "Install this setup script and these checks?"
            : "Install this setup script?",
      ...rendered,
    },
    ...(diagnosis.trunk === undefined ? {} : { trunk: diagnosis.trunk }),
    ...(kept === undefined
      ? {
          setup: {
            candidate: answer.candidate,
            sources: answer.sources,
            verified: verifiedRecord(verification, answer.check),
            secrets: answer.report.secretsExpected.trim(),
          },
        }
      : { kept }),
    checks: {
      proven: diagnosis.proven,
      sources: answer.checkSources,
      leftOut: reasons(diagnosis.leftOut),
      alwaysRun: reasons(diagnosis.alwaysRun),
    },
    against,
    ...carried,
  });
}

/** What the model is told when it answers the doctor's question by itself. */
/**
 * What the user's reply to the doctor's question does: installs what the
 * proposal holds, has the pass run again with their words, or drops it.
 * `saw` is the question their message was sent with before them, and their
 * words; nothing happens unless that is the very question that waits. What is
 * installed is the record's script and checks, which is what its document
 * showed, and only while the files it was made from and the installed files
 * are as they were then. Resolves with the line of the call's row; what was
 * installed, or declined, is a notice of its own (`told`). `signal` is the
 * run's: stopped before the reply is used up, nothing happens and the
 * question still waits; stopped later, no further file is written, and
 * what was is said.
 */
export async function answerDoctor(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  repo: Repository,
  reply: DoctorReply,
  saw: Seen | undefined,
  signal?: AbortSignal,
): Promise<{ summary: string; told: boolean }> {
  const question = readDoctorQuestion(repo);
  if (!question || question.id !== asked) asksOnly();
  if (!question) throw refusal(refusals.doctorNothingWaits);
  // Their word is for the question they sent it with before them, no other.
  // Under a question that was put in the chat later, no reply reaches this
  // one until that one is settled.
  if (saw?.question !== question.id) {
    const now = askedNow();
    throw refusal(
      now !== undefined && now !== question.id
        ? refusals.doctorUnder
        : refusals.doctorUnseen,
    );
  }
  deps.live?.();
  const settle = (): void => {
    // A run that was stopped uses no reply up: the question still waits.
    if (signal?.aborted) throw refusal(refusals.doctorStopped);
    // A message answers once: whatever comes of it, the question is over.
    if (!withdrawDoctorQuestion(repo, question.id))
      throw refusal(refusals.doctorNothingWaits);
    withdraw(question.id);
    asksOnly();
  };
  if (reply === "decline") {
    settle();
    say(deps, {
      level: "quiet",
      text:
        question.kind === "open"
          ? "Declined: the question about the setup. Nothing was worked out or installed."
          : "Declined: the proposed setup. Nothing was installed.",
    });
    return { summary: "Declined", told: true };
  }
  if (reply === "again") {
    let begun = false;
    const pass = deepPass(ctx, deps, repo, {
      // Used up only now: where another pass runs, the reply was for nothing.
      begun: () => {
        settle();
        begun = true;
      },
      answer: saw.words,
      answers:
        question.kind === "open"
          ? { questions: question.document.summary }
          : {
              ...(question.setup ? { setup: question.setup.candidate } : {}),
              checks: question.checks.proven,
            },
      ...(question.problem ? { problem: question.problem } : {}),
      ...(question.item ? { item: question.item } : {}),
    });
    // It begins, or is refused, before it waits for anything.
    if (!begun) await pass;
    // Beside the conversation: it posts what comes of it, and holds no turn.
    void pass.catch((error) => {
      try {
        // A session that ended has no chat to say it in.
        deps.live?.();
        say(deps, {
          level: "error",
          text: `The setup could not be worked out: ${errorMessage(error)}\n/health setup tries again.`,
        });
      } catch {
        // Nobody is there to read it.
      }
    });
    return {
      summary: "Orca works the setup out again with what you wrote",
      told: false,
    };
  }
  if (question.kind !== "proposal")
    throw new Error(
      "Nothing to install: Orca asked what it could not work out, and proposed nothing yet. A reply to that runs it again.",
    );
  const { proven } = question.checks;
  const script = question.setup;
  if (reply === "install-setup" && !script)
    throw new Error(
      "Nothing installed: this proposal has no setup script, only checks.",
    );
  if (reply === "install-checks" && proven.length === 0)
    throw new Error(
      "Nothing installed: this proposal has no checks, only a setup script.",
    );
  const owner = ownSetup(
    repo,
    `Nothing installed: ${SETUP_HELD}. Reply again once it is over.`,
  );
  const wrote: InstalledFile[] = [];
  /** What is replaced, where it is kept. */
  const copies = new Map<InstalledFile, string>();
  try {
    // One commit of the main branch, taken once: its files are compared
    // with those the proposal was proved on, and both installed files are
    // stamped from it, wherever the branch goes while they are written.
    const rev = await commitOf(
      deps.pi,
      repo.root,
      await resolveTrunk(deps.pi, repo.root, question.trunk),
    );
    const outdated = await proposalOutdated(deps.pi, repo.root, question, rev);
    deps.live?.();
    if (outdated !== undefined) {
      settle();
      throw new Error(
        `Nothing was installed: since this proposal was shown, ${outdated}. /health setup makes a new one.`,
      );
    }
    settle();
    /** For before each write: the run goes on, and so does the session. */
    const going = (): void => {
      if (signal?.aborted) throw new Error("the run was stopped");
      deps.live?.();
    };
    /** Copies the installed `which` first when `other` says that its text is not what takes its place. */
    const keep = (which: InstalledFile, other: (text: string) => boolean) => {
      const file = installedFile(repo.root, which);
      const text = textOf(file);
      if (text !== null && (!holds(file, text) || other(text)))
        copies.set(which, keepReplaced(repo.root, which, file));
    };
    // The checks go only beside the script they were proven with: the one that
    // was shown, or the one just put there.
    const against = { ...question.against };
    /**
     * Has `install` put the proposed `which` in place, which is then what
     * Orca proposed last. `carried` are the user's edits that it honours.
     */
    const put = async (
      which: InstalledFile,
      carried: Pick<Installed, "lines" | "checks">,
      install: (
        before: (text: string) => void,
        placed: () => void,
      ) => Promise<unknown>,
    ): Promise<void> => {
      await recordInstalled(
        repo.root,
        which,
        (text) => {
          against[which] = digestOf(text);
          return { stamped: text, proposed: text, ...carried };
        },
        (placing, placed) =>
          install((text) => {
            going();
            placing(text);
            assertDestination(repo.root, against, "setup");
            assertDestination(repo.root, against, which);
          }, placed),
      );
      wrote.push(which);
      const copy = copies.get(which);
      if (copy !== undefined) pruneReplaced(repo.root, which, copy);
    };
    const newScript = reply === "install-checks" ? undefined : script;
    const newChecks = reply !== "install-setup" && proven.length > 0;
    const there = readChecks(repo.root);
    const edits = readHandEdits(repo.root, textOf(setupFile(repo.root)), there);
    try {
      going();
      // Both copies before the first file is replaced: without one, neither is.
      if (newScript)
        keep("setup", (text) => {
          const { before, after } = scriptChange(text, newScript.candidate);
          return before !== after;
        });
      if (newChecks)
        keep("checks", (text) => {
          const read = parseChecks(text);
          return (
            read.state !== "valid" || !sameChecks(read.file.checks, proven)
          );
        });
      if (newScript)
        await put(
          "setup",
          linesCarried(edits.setup, candidateBody(newScript.candidate)),
          (before) =>
            installSetup(deps.pi, repo.root, newScript.candidate, {
              sources: newScript.sources,
              verified: newScript.verified,
              trunk: rev,
              before,
            }),
        );
      if (newChecks)
        await put(
          "checks",
          checksCarried(
            edits.checks,
            there.state === "valid" ? there.file.checks : [],
            proven,
          ),
          (before, placed) =>
            installChecks(deps.pi, repo.root, proven, {
              placed,
              sources: question.checks.sources,
              trunk: rev,
              before,
            }),
        );
    } catch (error) {
      // What was copied and then stayed where it was is no replaced file.
      for (const [which, copy] of copies)
        if (!wrote.includes(which)) {
          copies.delete(which);
          fs.rmSync(copy, { force: true });
        }
      const [copy] = copies.values();
      throw new Error(
        `${wrote.length ? "Only the setup script was installed" : "Nothing was installed"}: ${errorMessage(error)}. ${copy ? `The script from before is kept in ${copy}. ` : ""}The proposal is over; /health setup makes a new one.`,
      );
    } finally {
      if (wrote.length) deps.changed?.();
    }
  } finally {
    owner.release();
  }
  say(
    deps,
    installedSays({
      setup: wrote.includes("setup"),
      ...(wrote.includes("checks") ? { checks: proven } : {}),
      leftOut: question.checks.leftOut,
      alwaysRun: question.checks.alwaysRun,
      secrets: script?.secrets ?? "",
      secretsDir: path.join(repo.root, ".orca", "secrets"),
      replaced: [...copies.values()],
    }),
  );
  // Only what was installed can have fixed it; it shows again if it did not.
  // What the user decided about it meanwhile, here or in another Pi, stands.
  if (question.item) {
    try {
      decide(
        question.item.dir,
        question.item.id,
        {
          state: "done",
          note: `/health setup installed ${wrote.map((one) => (one === "setup" ? ".orca/setup" : ".orca/checks.json")).join(" and ")}`,
        },
        undefined,
        question.item.decided,
      );
    } finally {
      deps.changed?.();
    }
  }
  return { summary: "Installed", told: true };
}

/**
 * Whether the question this chat asks is still the record's and holds, for
 * a look, which asks nothing: what the chat asked before and the record no
 * longer holds, or holds out of date, is withdrawn from the chat, as by
 * every reader of the record.
 */
async function stillAsked(
  pi: ExtensionAPI,
  repo: Repository,
): Promise<boolean> {
  const question = readDoctorQuestion(repo);
  const was = asked;
  const mine = question !== undefined && question.id === was;
  // The record is the next command's to drop, which says so.
  const outdated =
    mine && question.kind === "proposal"
      ? await proposalOutdated(pi, repo.root, question)
      : undefined;
  // Only what was judged is withdrawn: a pass may have asked anew meanwhile.
  if (asked !== was) return false;
  if (!mine || outdated !== undefined) asksOnly();
  return mine && outdated === undefined;
}

/** The item `id` names: itself, or the one entry or signal it begins. */
function find(listing: HealthListing, id: string): HealthItem | undefined {
  const exact = listing.items.find((item) => item.id === id);
  if (exact) return exact;
  const begun = listing.items.filter(
    (item) => item.kind !== "live" && item.id.startsWith(id),
  );
  return begun.length === 1 ? begun[0] : undefined;
}

/** The commit in what an entry says of the Orca it was seen on. */
const commitIn = (orca: string): string | undefined =>
  orca
    .split(/\s+/)
    .findLast((word) => /^[0-9a-f]{7,40}\+?$/.test(word))
    ?.replace(/\+$/, "");

/**
 * `/orca init` and `/health status`. Health says what is wrong; this is how
 * it is fixed, and only ever because the user asked: it lists what there
 * is, runs the fix of one item (`fixOf` says which), or records what the
 * user decided about one. It installs nothing: what a pass proved is asked
 * about in the chat, and the user's reply installs it (`answerDoctor`).
 */
export async function runDoctor(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  request: DoctorRequest,
): Promise<void> {
  const said = request.verb === "init" ? "/orca init" : "/health";
  const version = await runningVersion(deps.pi);
  const location = await locateRepo(deps.pi, ctx.cwd);
  const outside =
    location.kind === "none"
      ? `${said}: ${location.reason}${location.convertible ? "" : "; /git worktree init converts a repository or clones a url"}`
      : undefined;
  const repo =
    outside === undefined ? await repository(deps.pi, ctx.cwd) : undefined;
  const wantsSetup =
    request.verb === "init" ||
    (request.verb === "fix" &&
      (request.id === "setup" || request.id === "checks"));
  // Said before the health records are looked for: outside a layout those may have no place.
  if (!repo && wantsSetup) {
    tell(ctx, deps, outside ?? said, "warning");
    return;
  }
  const place = await healthPlace(deps.pi, ctx.cwd, deps.home ?? os.homedir());
  // One read of the facts serves the report and the list.
  let board: Board;
  try {
    board = await readBoard(deps.pi, place);
  } catch (error) {
    // Health records that do not read keep nobody from the setup they asked for.
    if (!(repo && wantsSetup)) throw error;
    deps.live?.();
    say(deps, {
      level: "warning",
      text: `The saved reports could not be read: ${errorMessage(error)}\nThe setup script and the checks do not need them.`,
    });
    if (request.verb === "init") {
      // What the setup lacks is asked of the repository alone.
      const first = liveIssues(await readLiveFacts(deps.pi, repo)).find(
        (issue) => issue.fix === "setup",
      );
      if (!first) {
        say(deps, { level: "info", text: NOTHING_TO_SET_UP });
        return;
      }
    }
    await deepPass(ctx, deps, repo);
    return;
  }
  const { listing } = board;
  // What was just read may be news to the footer and the view: the trunk
  // may have moved, which no file they watch shows. A mark says so itself.
  if (!isDoctorMark(request.verb)) deps.changed?.();
  /** Which entries were seen on an Orca that is an ancestor of the one that runs. */
  const older = new Map<string, boolean>();
  for (const item of listing.items) {
    const commit = item.open && item.entry && commitIn(item.entry.orca);
    if (commit && commit !== version.commit && !older.has(commit))
      older.set(commit, await hasCommit(deps.pi, version, commit));
  }
  // A question that waits is said to wait here only once this chat asks it:
  // one that another Pi's pass left is put here first, so a reply answers it.
  let waits: "here" | "outside" | undefined;
  // Asked of the record also where none waits: what this chat asked before
  // and the record no longer holds is withdrawn there.
  if (repo)
    waits =
      deps.asks?.() === false
        ? readDoctorQuestion(repo) !== undefined
          ? "outside"
          : undefined
        : deps.silent
          ? (await stillAsked(deps.pi, repo))
            ? "here"
            : undefined
          : (await askDoctorAgain(ctx, deps, repo).catch(() => false))
            ? "here"
            : undefined;
  const report = (): Said =>
    doctorReport({
      listing,
      ...(repo && board.facts
        ? {
            repository: {
              setup: board.facts.setup,
              checks: board.facts.checks,
              secrets: countSecrets(repo.root),
            },
          }
        : {}),
      ...(repo && !board.facts
        ? { unread: board.failed ?? "nobody knows why" }
        : {}),
      ...(board.facts && board.failed !== undefined
        ? { failed: board.failed }
        : {}),
      orca: {
        version: versionSays(version),
        root: version.root,
      },
      seenOn: (item) => {
        const commit = item.entry && commitIn(item.entry.orca);
        return commit === undefined || commit === version.commit
          ? "running"
          : { commit, older: older.get(commit) === true };
      },
      ...(waits ? { waits } : {}),
    });

  if (request.verb === "init" || request.verb === "list") {
    const first = listing.items.find(
      (item) => item.kind === "live" && item.live?.fix === "setup",
    );
    say(deps, report());
    // The report names some: a model that looks gets every id.
    if (deps.silent) {
      const every = lookList(listing);
      if (every !== undefined) deps.heard?.(every, "info");
    }
    if (request.verb === "list" || !repo) return;
    if (!board.facts) {
      // Nothing is known of either file: that is no "up to date".
      tell(
        ctx,
        deps,
        `${said}: the setup script and the checks could not be read, so nothing was set up. /health setup makes them again anyway.`,
        "error",
      );
      return;
    }
    if (!first) {
      say(deps, { level: "info", text: NOTHING_TO_SET_UP });
      return;
    }
    await deepPass(ctx, deps, repo);
    return;
  }

  const item = find(listing, request.id);
  if (request.verb === "fix" && repo && wantsSetup) {
    // The direct route to the deep pass, also when nothing is wrong with either.
    await deepPass(ctx, deps, repo);
    return;
  }
  if (!item) {
    tell(
      ctx,
      deps,
      `${said}: nothing in the list is called ${visibleText(request.id)}. /health status shows the list.`,
      "error",
    );
    return;
  }
  if (request.verb === "show") {
    say(deps, lookItem(item));
    return;
  }
  if (request.verb === "reopen") {
    deps.live?.();
    tell(
      ctx,
      deps,
      reopen(item.dir, item.id)
        ? `Open again: ${item.id}`
        : `${item.id} was neither marked done nor dismissed, so nothing changed.`,
      "info",
    );
    deps.changed?.();
    return;
  }
  if (item.kind === "signal") {
    tell(
      ctx,
      deps,
      `${item.id} is a report nobody has confirmed yet, so there is nothing to fix or to mark.`,
      "warning",
    );
    return;
  }
  if (request.verb === "done") {
    if (item.live) {
      tell(
        ctx,
        deps,
        `"${item.id}" cannot be marked done: Orca reads it from the repository, and takes it off the list once it is fixed.\nTo hide it until something changes: /health dismiss ${item.id}`,
        "warning",
      );
      return;
    }
    deps.live?.();
    decide(item.dir, item.id, { state: "done" });
    tell(
      ctx,
      deps,
      `Marked done: ${item.id}. It comes back if the same problem is seen again.`,
      "info",
    );
    deps.changed?.();
    return;
  }
  if (request.verb === "dismiss") {
    deps.live?.();
    decide(item.dir, item.id, {
      state: "dismissed",
      ...(item.live ? { bound: item.live.state } : {}),
    });
    tell(
      ctx,
      deps,
      item.live
        ? item.state === "blocking"
          ? `Hidden: ${item.id}. It still keeps builds from starting, and /health status goes on saying so.`
          : `Hidden: ${item.id}. It comes back if the files change again.`
        : `Hidden: ${item.id}. To bring it back: /health reopen ${item.id}`,
      "info",
    );
    deps.changed?.();
    return;
  }

  // The fix of an entry, or of a live issue that is fixed by hand.
  const fix = fixOf(item);
  if (!fix) return;
  const entry = item.entry;
  if (fix.route === "setup" && entry) {
    if (!repo) {
      tell(ctx, deps, outside ?? said, "warning");
      return;
    }
    await deepPass(ctx, deps, repo, {
      problem: {
        cause: entry.cause,
        evidence: entry.evidence,
        improvement: entry.improvement,
      },
      // The install that fixes it marks it done, unless the user decided since.
      item: { dir: item.dir, id: item.id, decided: item.decided?.at ?? null },
    });
    return;
  }
  if (fix.route === "objective" && entry && repo && deps.handsOn) {
    const { idea, title } = objectiveOf(entry);
    // The first line is the row's: the rest is for the model alone. The
    // report stays open: whoever asked marks it once it is fixed.
    deps.heard?.(
      `Nothing was started: an objective fixes this report.\nYou make it: call hub_new with an idea that begins with what is to be fixed, in a line of your own, and then has the data below as it is, which a validator wrote. The report stays open until the user marks it.\n${JSON.stringify({ title, idea })}`,
      "info",
    );
    return;
  }
  if (fix.route === "objective" && entry && repo && deps.create) {
    const { idea, title } = objectiveOf(entry);
    const made = await deps.create(ctx, repo, idea, title);
    if (!made) {
      deps.heard?.("No objective was created for it: see the chat", "error");
      return;
    }
    const done = decide(
      item.dir,
      item.id,
      { state: "done", note: `objective ${made.key}` },
      undefined,
      item.decided?.at ?? null,
    );
    // The chat has said so already, by the notice of its creation.
    deps.heard?.(
      `Created ${made.title} for it\nObjective ${made.key}, on ${made.branch}. ${done ? "The report is marked done." : "The report keeps the mark that was set meanwhile."}`,
      "info",
    );
    deps.changed?.();
    return;
  }
  say(deps, describeItem(item));
}
