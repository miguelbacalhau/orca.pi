import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
  acquireOwnership,
  type Exec,
  ExecutionScope,
  scopedExec,
  withExecutionScope,
} from "../../core/execution/api.ts";
import { visibleText } from "../../core/layout/api.ts";
import { input } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  type CheckProof,
  checkInputs,
  countSecrets,
  installSetup,
  pathsProven,
  proven,
  resolveTrunk,
  type SetupStatus,
  scriptBody,
  setupFile,
  setupStatus,
  type Verification,
  verified,
  verifySetup,
} from "../../core/provision/api.ts";
import { locateRepo, readSnapshot } from "../../core/worktree/api.ts";
import { spawnChoice } from "../../session/agents/api.ts";
import { describeVersion, runningVersion } from "../../session/version/api.ts";
import { decideDocument } from "./approval.ts";
import { DOCTOR, endTurn, takeCheckSlot } from "./check-slot.ts";
import {
  type ChecksFile,
  type ChecksStatus,
  checkLine,
  checksFile,
  checksReadiness,
  checksStatus,
  countChecks,
  describeChecks,
  installChecks,
  pathsRefusal,
  type RepoCheck,
  readChecks,
  repoCheckSchema,
} from "./checks.ts";
import { resolveModels } from "./config.ts";
import { validate } from "./contracts.ts";
import {
  describeFix,
  doctorList,
  fixOf,
  isDoctorMark,
  objectiveOf,
} from "./doctor-fix.ts";
import { type Board, healthPlace, readBoard } from "./health-board.ts";
import { liveIssues, readLiveFacts } from "./health-live.ts";
import { decide, reopen } from "./health-store.ts";
import type { HealthItem, HealthListing } from "./health-view.ts";
import { orcaNotice } from "./notice.ts";
import { readTools, type StageRunner } from "./stage-runner.ts";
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

/** What one deep pass produced. Nothing here has touched `.orca/setup` or `.orca/checks.json`. */
export interface Diagnosis {
  answer: DoctorAnswer;
  /** The last verification; undefined when the agent was undetermined. */
  verification: Verification | undefined;
  /** How many revision requests the agent received. */
  repairs: number;
  /** The trunk the candidate was verified at. */
  trunk: string | undefined;
  /** The last answer's checks this code proved, in its order. */
  proven: RepoCheck[];
  /** The last answer's checks it could not prove: red, too slow, or dirtying. */
  leftOut: LeftOut[];
  /**
   * The proven checks whose `paths` it could not prove, as answered in the
   * last round that gave them. Each is in `proven` without them, so it runs
   * in every final acceptance.
   */
  alwaysRun: LeftOut[];
}

/** Why a proof does not prove its check; undefined when it does. */
export function unproven(
  check: RepoCheck,
  proof: CheckProof | undefined,
): string | undefined {
  if (proof === undefined)
    return "not run: the provisioning candidate failed first";
  if (proof.timedOut) return `exceeded its ${check.timeout}s timeout`;
  if (proof.rc !== 0) return `red on the trunk (rc ${proof.rc})`;
  if (!proof.clean)
    return `left the tree dirty: ${proof.dirty.join(", ") || "(tracked bytes changed)"}`;
  return proven(proof) ? undefined : "unproven";
}

/**
 * Why the `paths` of a proven check are not proven, so that it has to run
 * every time; undefined when they are, or it has none. `refused` is what
 * was wrong with them before anything ran (`refusedPaths`).
 */
export function unprovenPaths(
  check: RepoCheck,
  proof: CheckProof | undefined,
  refused?: string,
): string | undefined {
  if (check.paths === undefined) return undefined;
  if (refused !== undefined) return refused;
  const alone = proof?.inputs;
  if (alone === undefined)
    return "no run on its inputs alone was possible: the throwaway worktree could not be reduced to them";
  if (alone.timedOut)
    return `exceeded its ${check.timeout}s timeout on its inputs alone`;
  if (alone.rc !== 0) return `red on its inputs alone (rc ${alone.rc})`;
  return proof !== undefined && pathsProven(proof) ? undefined : "unproven";
}

/** Why a later entry of an id is left out; it has no proof of its own. */
const REPEATS = "repeats an earlier check's id";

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
 * trunk does not hold and a git that failed are told apart by it. Such paths
 * are not proven at all.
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
          `no inputs at the trunk: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }
  return refused;
}

/**
 * Splits an answer's checks by the verification's proofs. A repeated id
 * keeps its first entry; the later ones are left out unrun. A proven check
 * whose paths are not is proven without them, and named in `alwaysRun`: no
 * unproven path leaves here in `proven`.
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
    const always = unprovenPaths(check, proof, refused.get(check.id));
    const { paths: _paths, ...plain } = check;
    result.proven.push(always === undefined ? check : plain);
    if (always !== undefined) result.alwaysRun.push({ check, why: always });
  }
  return result;
}

/**
 * `checks` (`distinct`) as the throwaway worktree runs them: each with its
 * paths, for the second run on those alone, unless they were refused.
 */
function probes(
  checks: readonly RepoCheck[],
  refused: ReadonlyMap<string, string>,
) {
  return checks.map((check) => ({
    id: check.id,
    run: check.run,
    timeoutMs: check.timeout * 1000,
    ...(check.paths && !refused.has(check.id) ? { paths: check.paths } : {}),
  }));
}

export interface DeriveOptions {
  agent: StageRunner;
  exec: Exec;
  /** The user's answer to a previous pass's open questions. */
  answer?: string;
  /** What a health validator confirmed to be wrong with what is installed. */
  problem?: KnownProblem;
  /** Live scopes the session stops and drains on switch or shutdown. */
  scopes?: Set<ExecutionScope>;
  signal?: AbortSignal;
  /** Wall-clock cap per verification run; the envelope's default otherwise. */
  timeoutMs?: number;
}

/** A verification as the agent and the approval read it. */
export function renderVerification(verification: Verification): string {
  const check =
    verification.checkRc === undefined ? "-" : String(verification.checkRc);
  return `rc=${verification.rc} check_rc=${check} seconds=${verification.seconds} clean=${verification.clean ? "yes" : "no"}`;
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
 * The deep pass: the doctor agent reads the trunk worktree and proposes a
 * provisioning candidate and the repository's checks; this code proves
 * both with `verifySetup` — each check in the provisioned throwaway
 * worktree, green, within its timeout, the tree left clean, stdin closed —
 * and sends any failure back as a revision request, at most
 * `REPAIR_ROUNDS` times. Checks still unproven after that are left out and
 * named. A final check's `paths` are proven by a second run on its inputs
 * alone, and go back the same way; those still unproven after that are
 * dropped, and the check runs every time. The agent never executes anything, so the verification in the
 * result is our evidence, not its report. Installs nothing.
 */
export async function deriveSetup(
  ctx: ExtensionContext,
  repo: Repository,
  options: DeriveOptions,
): Promise<Diagnosis> {
  const directory = path.join(repo.storage, "doctor");
  fs.mkdirSync(directory, { recursive: true });
  const owner = acquireOwnership(path.join(directory, "owner"));
  const scope = new ExecutionScope(options.signal);
  options.scopes?.add(scope);
  try {
    const exec: Exec = { exec: scopedExec(scope) };
    const trunk = await resolveTrunk(options.exec, repo.root);
    const cwd = await trunkWorktree(options.exec, ctx, trunk);
    const file = setupFile(repo.root);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const status = await setupStatus(options.exec, repo.root);
    const installed = readChecks(repo.root);
    // Resolved once: every revision of this derivation runs on the same row.
    const row = spawnChoice(resolveModels(ctx, repo).tools.doctor);
    const task = {
      repositoryRoot: repo.root,
      trunk: trunk ?? null,
      worktree: cwd,
      currentSetup: current,
      status,
      currentChecks:
        installed.state === "valid"
          ? installed.file.checks
          : installed.state === "invalid"
            ? `invalid: ${installed.reason}`
            : null,
      secrets: describeSecrets(countSecrets(repo.root)),
      ...(options.answer ? { userAnswer: options.answer } : {}),
      // A model wrote it: data for the agent to check, like every source.
      ...(options.problem ? { knownProblem: options.problem } : {}),
    };
    let revision: unknown;
    let verification: Verification | undefined;
    // The paths that a round could not prove, each check (an id and a run)
    // with its last reason, whatever the rounds since came to.
    let unprovenBefore: LeftOut[] = [];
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
              stage: "doctor",
              schema: doctorSchema,
              prompt,
              options: {
                prompt,
                cwd,
                ...row,
                tools: readTools,
                noExtensions: true,
                approve: true,
              },
            }),
          ),
        ),
        "doctor answer",
      );
      if (answer.outcome === "undetermined" || answer.candidate.trim() === "")
        return {
          answer: { ...answer, outcome: "undetermined" },
          verification: undefined,
          repairs,
          trunk,
          proven: [],
          leftOut: [],
          alwaysRun: [],
        };
      const first = distinct(answer.checks);
      const refused = await refusedPaths(exec, repo.root, trunk, first);
      scope.assertOpen();
      verification = await verifySetup(exec, repo.root, answer.candidate, {
        check: answer.check,
        checks: probes(first, refused),
        turn: async () => {
          const release = await takeCheckSlot(
            repo,
            DOCTOR,
            scope.signal,
            (whose) =>
              ctx.ui.notify(
                `The doctor waits for the checks of ${whose}`,
                "info",
              ),
          );
          const checks = new ExecutionScope();
          return { scope: checks, end: () => endTurn(checks, release) };
        },
        trunk,
        signal: scope.signal,
        timeoutMs: options.timeoutMs,
      });
      const sorted = sortChecks(answer.checks, verification, refused);
      // A check whose paths this round proved, or failed to prove anew, has
      // no older reason. Any other keeps its own: a revision that gave the
      // paths up answered the evidence and asks for no further round, and why
      // the check runs every time is still that reason.
      const same = (a: RepoCheck, b: RepoCheck) =>
        a.id === b.id && a.run === b.run;
      unprovenBefore = [
        ...unprovenBefore.filter(
          ({ check }) =>
            !sorted.alwaysRun.some((a) => same(a.check, check)) &&
            !sorted.proven.some((c) => same(c, check) && c.paths !== undefined),
        ),
        ...sorted.alwaysRun,
      ];
      if (
        (verified(verification) &&
          sorted.leftOut.length === 0 &&
          sorted.alwaysRun.length === 0) ||
        repairs === REPAIR_ROUNDS
      )
        return {
          answer,
          verification,
          repairs,
          trunk,
          ...sorted,
          // Of the checks that are offered, and so without their paths.
          alwaysRun: unprovenBefore.filter(({ check }) =>
            sorted.proven.some((c) => same(c, check) && c.paths === undefined),
          ),
        };
      revision = {
        instruction:
          "Your candidate or some of your checks failed verification in a throwaway worktree. Revise what this evidence shows to be wrong, or answer undetermined and explain in the report why the sources disagree with the repository. A check that is red on the trunk itself cannot gate anything: drop it and name it in report.checks. A check in unprovenPaths is itself proven, but its paths are not: widen or correct them by what its second run shows, or give it none, and it runs every time.",
        previousCandidate: answer.candidate,
        previousCheck: answer.check,
        previousChecks: answer.checks,
        failingChecks: sorted.leftOut.map(({ check, why }) => {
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
        }),
        unprovenPaths: sorted.alwaysRun.map(({ check, why }) => {
          const alone = verification?.checks.find(
            (p) => p.id === check.id,
          )?.inputs;
          return {
            id: check.id,
            paths: check.paths,
            why,
            ...(alone
              ? { rc: alone.rc, seconds: alone.seconds, tail: alone.tail }
              : {}),
          };
        }),
        verification: {
          rc: verification.rc,
          checkRc: verification.checkRc ?? null,
          clean: verification.clean,
          dirty: verification.dirty,
          seconds: verification.seconds,
          tail: verification.tail,
          secrets: verification.secrets,
        },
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

/** `absent`, `empty`, or `N files`: the secrets tree in one fact. */
export function describeSecrets(count: number | undefined): string {
  if (count === undefined) return "absent";
  if (count === 0) return "empty";
  return `${count} file${count === 1 ? "" : "s"}`;
}

/** One line per fact of the current state, as both verbs show it first. */
export function describeStatus(
  status: SetupStatus,
  secrets: number | undefined,
  checks: ChecksStatus,
): string {
  const setup = (() => {
    switch (status.state) {
      case "absent":
        return ".orca/setup: absent — worktrees get tracked files only";
      case "unstamped":
        return `.orca/setup: unstamped (${status.lines} lines, hand-written or edited past install) — its drift check cannot work`;
      case "current":
        return `.orca/setup: current (${status.lines} lines, verified ${status.header.verified ?? "-"})`;
      case "drifted":
        return `.orca/setup: drifted — changed since it was derived: ${status.changed.join(", ") || "(sources)"}`;
    }
  })();
  return `${setup}\n${describeChecks(checks)}\n.orca/secrets: ${describeSecrets(secrets)}`;
}

/** The provisioning half of the readiness line; anything but `current` warns. */
function provisioningReadiness(status: SetupStatus): string {
  switch (status.state) {
    case "current":
      return `Provisioning: current (verified ${status.header.verified?.split(" ")[0] ?? "-"})`;
    case "absent":
      return "Provisioning: absent — worktrees get tracked files only";
    case "unstamped":
      return "Provisioning: unstamped — .orca/setup runs, but nothing checks it against the repository";
    case "drifted":
      return `Provisioning: drifted — changed since .orca/setup was derived: ${status.changed.join(", ") || "its sources"}`;
  }
}

/**
 * The readiness line the research result carries,
 * naming both `.orca/setup` and `.orca/checks.json`. Either one missing,
 * unstamped, invalid, or drifted warns and points at `/orca doctor`; it
 * never blocks.
 */
export function readinessLine(
  setup: SetupStatus,
  checks: ChecksStatus,
): string {
  const warn = setup.state !== "current" || checks.state !== "current";
  const line = `${provisioningReadiness(setup)} · ${checksReadiness(checks)}`;
  return warn ? `! ${line}. Run /orca doctor.` : line;
}

/** `readinessLine` for the repository at `root`; never throws, since it only informs. */
export async function readinessSummary(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<string> {
  try {
    return readinessLine(
      await setupStatus(exec, root, trunk),
      await checksStatus(exec, root, trunk),
    );
  } catch (error) {
    return `! Readiness: unknown — ${errorMessage(error)}`;
  }
}

/**
 * A line diff of `before` against `after`, every line kept, `-`/`+`/space
 * prefixed: the user's hand edits to an installed script stay visible.
 */
export function lineDiff(before: string, after: string): string {
  const a = before.replace(/\n$/, "").split("\n");
  const b = after.replace(/\n$/, "").split("\n");
  // Longest common subsequence table, from the end.
  const lcs = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] =
        a[i] === b[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (
      j < b.length &&
      (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])
    ) {
      lines.push(`+ ${b[j]}`);
      j++;
    } else {
      lines.push(`- ${a[i]}`);
      i++;
    }
  }
  return lines.join("\n");
}

function fence(language: string, body: string): string {
  const ticks = body.includes("```") ? "````" : "```";
  return `${ticks}${language}\n${body.replace(/\n$/, "")}\n${ticks}`;
}

/** The report sections, "What it excluded" first. */
function reportSections(answer: DoctorAnswer): string {
  const r = answer.report;
  return [
    ["What it excluded, and why", r.excluded],
    ["What it does", r.whatItDoes],
    ["Warm-run cost", r.warmCost],
    ["Concurrency", r.concurrency],
    ["Secrets it expects", r.secretsExpected],
    ["Open questions", r.openQuestions],
    ["Checks, and the ones left out", r.checks],
  ]
    .map(([title, body]) => `### ${title}\n\n${body.trim() || "None."}`)
    .join("\n\n");
}

/**
 * The checks section: the proven ones, as a diff against the installed
 * file's when there is one, then each check left out and why.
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
    : "None proven: .orca/checks.json is not offered.";
  const left = leftOut.length
    ? leftOut
        .map(({ check, why }) => `- \`${check.id}\` (\`${check.run}\`): ${why}`)
        .join("\n")
    : "None.";
  return [
    `## Checks: ${proven.length ? countChecks(proven) : "none"} proven`,
    `**Sources:** ${answer.checkSources.join(", ") || "none"}`,
    `### Checks${installed === null || !proven.length ? "" : " (diff against the installed .orca/checks.json)"}\n\n${list}`,
    `### Left out, and why\n\n${left}`,
    ...(alwaysRun.length
      ? [
          `### Run in every final acceptance: their paths are not proven\n\n${alwaysRun
            .map(
              ({ check, why }) =>
                `- \`${check.id}\` (\`${(check.paths ?? []).join("`, `")}\`): ${why}`,
            )
            .join("\n")}`,
        ]
      : []),
  ].join("\n\n");
}

/**
 * The approval's summary and full document. The candidate is shown
 * verbatim, as a diff against the installed body when one exists; the
 * checks likewise against the installed `.orca/checks.json`.
 */
export function renderDiagnosis(
  diagnosis: Diagnosis,
  current: string | null,
  installedChecks: ChecksFile | null = null,
): { summary: string; details: string } {
  const { answer, verification } = diagnosis;
  const candidate =
    current === null
      ? fence("bash", answer.candidate)
      : fence("diff", lineDiff(scriptBody(current), answer.candidate));
  const evidence = verification
    ? `**Verified:** ${renderVerification(verification)}${answer.check ? ` — check: \`${answer.check}\`` : " — no check command found"}${diagnosis.repairs ? ` (after ${diagnosis.repairs} repair round${diagnosis.repairs === 1 ? "" : "s"})` : ""}`
    : "**Verified:** not run";
  const summary = [
    `## Provisioning: ${answer.outcome}`,
    evidence,
    `**Sources:** ${answer.sources.join(", ") || "none"}`,
    `### What it excluded, and why\n\n${answer.report.excluded.trim() || "None."}`,
    `### Candidate${current === null ? "" : " (diff against the installed .orca/setup)"}\n\n${candidate}`,
    ...(answer.outcome === "undetermined"
      ? []
      : [renderChecks(diagnosis, installedChecks)]),
  ].join("\n\n");
  const details = [
    summary,
    reportSections(answer),
    ...(verification
      ? [
          `### Verification output\n\n${fence("text", verification.tail || "(no output)")}`,
          ...(verification.dirty.length
            ? [
                `### Left the tree dirty\n\n${verification.dirty.map((line) => `- \`${line}\``).join("\n")}`,
              ]
            : []),
          ...verification.checks.flatMap((proof) => [
            `### Check \`${proof.id}\`: rc=${proof.rc} seconds=${proof.seconds} clean=${proof.clean ? "yes" : "no"}${proof.timedOut ? " timed out" : ""}\n\n${fence("text", proof.tail || "(no output)")}`,
            ...(proof.inputs
              ? [
                  `### Check \`${proof.id}\` on its inputs alone: rc=${proof.inputs.rc} seconds=${proof.inputs.seconds}${proof.inputs.timedOut ? " timed out" : ""}\n\n${fence("text", proof.inputs.tail || "(no output)")}`,
                ]
              : []),
          ]),
        ]
      : []),
  ].join("\n\n");
  // A model, a script and the repository's files wrote most of this. It is
  // shown for approval, so nothing is dropped: a control character is drawn.
  return { summary: visibleText(summary), details: visibleText(details) };
}

/** The single-line `verified:` record the header keeps. */
function verifiedRecord(diagnosis: Diagnosis): string {
  const v = diagnosis.verification;
  if (v === undefined) return "-";
  const check = diagnosis.answer.check;
  return `rc=${v.rc} check_rc=${v.checkRc ?? "-"} seconds=${v.seconds}${check ? ` check=${JSON.stringify(check.replace(/\s+/g, " "))}` : ""}`;
}

/** A problem a health validator confirmed of the installed setup or checks. */
export interface KnownProblem {
  cause: string;
  evidence: string[];
  improvement: string;
}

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
  ): Promise<{ key: string } | undefined>;
  /** Called when a mark or an install changed what the health list shows. */
  changed?(): void;
  /**
   * Throws once the session that runs the command has ended: a mark is the
   * last word about its item, and no command of a session that is gone may
   * have it over what its successor recorded since.
   */
  live?(): void;
}

/**
 * A line of the doctor in the chat. What it says holds a model's words and
 * a command's output, so a control character in it is drawn, never obeyed.
 */
const say: typeof orcaNotice = (pi, text, level) =>
  orcaNotice(pi, visibleText(text), level);

/** What `/orca init` and `/orca doctor` are asked for. */
export type DoctorRequest =
  /** Check the layout, show the state, and fix the first issue of the setup. */
  | { verb: "init" }
  /** Say what there is to fix. */
  | { verb: "list" }
  /** The fix of one item: `setup` and `checks` are the deep pass. */
  | { verb: "fix"; id: string }
  /** What the user decides about one. */
  | { verb: "done" | "dismiss" | "reopen"; id: string };

/** The approval's accept labels, by what the pass can offer. */
export const APPROVE = {
  both: "Approve both",
  setup: "Approve .orca/setup only",
  checks: "Approve .orca/checks.json only",
  one: "Approve",
} as const;

/** Which of the two files a deep pass installed. */
type Installed = "setup" | "checks";

/**
 * The deep pass: derives, proves, shows and, only on the user's approval,
 * installs `.orca/setup` and `.orca/checks.json`, each approvable on its
 * own. An undetermined pass shows its open questions and runs again with
 * the user's answer. Returns what it installed.
 */
async function deepPass(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  repo: Repository,
  problem?: KnownProblem,
): Promise<Installed[]> {
  let answer: string | undefined;
  for (;;) {
    ctx.ui.notify("Doctor deriving worktree provisioning and checks…", "info");
    const diagnosis = await deriveSetup(ctx, repo, {
      agent: deps.agent,
      exec: deps.pi,
      answer,
      ...(problem ? { problem } : {}),
      scopes: deps.scopes,
    });
    const file = setupFile(repo.root);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const installed = readChecks(repo.root);
    const rendered = renderDiagnosis(
      diagnosis,
      current,
      installed.state === "valid" ? installed.file : null,
    );
    const reportFile = path.join(repo.storage, "doctor", "report.md");
    atomicText(reportFile, `${rendered.details}\n`);
    if (diagnosis.answer.outcome === "undetermined") {
      say(
        deps.pi,
        `The doctor could not derive a script it would stand behind\n${diagnosis.answer.report.openQuestions.trim() || "No open questions given."}\nReport: ${reportFile}`,
        "warning",
      );
      const reply = await input(
        ctx,
        "Answer the doctor's open questions to run it again (empty stops)",
        "What do you run in a fresh clone before you can build?",
      );
      if (!reply?.trim()) {
        say(deps.pi, `Nothing installed. Report: ${reportFile}`);
        return [];
      }
      answer = reply.trim();
      continue;
    }
    const verification = diagnosis.verification;
    if (verification === undefined || !verified(verification)) {
      say(
        deps.pi,
        `The candidate still fails verification after ${REPAIR_ROUNDS} repair rounds; nothing installed.\n${verification ? renderVerification(verification) : ""}\nReport: ${reportFile}`,
        "warning",
      );
      return [];
    }
    const withChecks = diagnosis.proven.length > 0;
    const accepts = withChecks
      ? [APPROVE.both, APPROVE.setup, APPROVE.checks]
      : [APPROVE.one];
    const title = withChecks
      ? "Install worktree provisioning and checks"
      : "Install worktree provisioning";
    const choice = await decideDocument(deps.pi, ctx, title, rendered.summary, {
      details: rendered.details,
      recordDecline: true,
      accepts,
      labels: {
        accept: APPROVE.one,
        decline: "Decline",
        details: "Full report",
      },
    });
    if (choice === undefined) return [];
    const lines: string[] = [];
    const wrote: Installed[] = [];
    if (choice !== APPROVE.checks) {
      const fingerprint = await installSetup(
        deps.pi,
        repo.root,
        diagnosis.answer.candidate,
        {
          sources: diagnosis.answer.sources,
          verified: verifiedRecord(diagnosis),
          trunk: diagnosis.trunk,
        },
      );
      wrote.push("setup");
      lines.push(
        `Installed ${file} (fingerprint ${fingerprint.slice(0, 12)}). New worktrees are provisioned with it.${diagnosis.answer.report.secretsExpected.trim() ? `\nSecrets it expects, to add under ${path.join(repo.root, ".orca", "secrets")}:\n${diagnosis.answer.report.secretsExpected.trim()}` : ""}`,
      );
    }
    if (withChecks && choice !== APPROVE.setup) {
      await installChecks(deps.pi, repo.root, diagnosis.proven, {
        sources: diagnosis.answer.checkSources,
        trunk: diagnosis.trunk,
      });
      wrote.push("checks");
      lines.push(
        `Installed ${checksFile(repo.root)} (${countChecks(diagnosis.proven)}${diagnosis.leftOut.length ? `; left out: ${diagnosis.leftOut.map((l) => l.check.id).join(", ")}` : ""}${diagnosis.alwaysRun.length ? `; run in every final acceptance, their paths not proven: ${diagnosis.alwaysRun.map((l) => l.check.id).join(", ")}` : ""}).`,
      );
    }
    say(deps.pi, lines.join("\n"), "success");
    return wrote;
  }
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

const NOTHING_TO_SET_UP =
  "Nothing to set up: .orca/setup and .orca/checks.json are current. /orca doctor setup derives them anew.";

/**
 * `/orca init` and `/orca doctor`. Health says what is wrong; this is how
 * it is fixed, and only ever because the user asked: it lists what there
 * is, runs the fix of one item (`fixOf` says which), or records what the
 * user decided about one. Whatever gets installed is approved first.
 */
export async function runDoctor(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  request: DoctorRequest,
): Promise<void> {
  const said = request.verb === "init" ? "/orca init" : "/orca doctor";
  // Which Orca answers comes first, and wherever the verb is run.
  const running = describeVersion(await runningVersion(deps.pi));
  const location = await locateRepo(deps.pi, ctx.cwd);
  const outside =
    location.kind === "none"
      ? `${said}: ${location.reason}${location.convertible ? "" : "; /worktree init converts a repository or clones a url"}\n${running}`
      : undefined;
  const repo =
    outside === undefined ? await repository(deps.pi, ctx.cwd) : undefined;
  const wantsSetup =
    request.verb === "init" ||
    (request.verb === "fix" &&
      (request.id === "setup" || request.id === "checks"));
  // Said before the health records are looked for: outside a layout those may have no place.
  if (!repo && wantsSetup) {
    ctx.ui.notify(outside ?? said, "warning");
    return;
  }
  const place = await healthPlace(deps.pi, ctx.cwd, deps.home ?? os.homedir());
  // One read of the facts serves the state's lines and the list.
  let board: Board;
  try {
    board = await readBoard(deps.pi, place);
  } catch (error) {
    // Health records that do not read keep nobody from the setup they asked for.
    if (!(repo && wantsSetup)) throw error;
    say(
      deps.pi,
      `${running}\nThe health records could not be read: ${errorMessage(error)}`,
      "warning",
    );
    if (request.verb === "init") {
      // What the setup lacks is asked of the repository alone.
      const first = liveIssues(await readLiveFacts(deps.pi, repo)).find(
        (issue) => issue.fix === "setup",
      );
      if (!first) {
        say(deps.pi, NOTHING_TO_SET_UP);
        return;
      }
      say(deps.pi, `Setting up · ${first.title}`);
    }
    if ((await deepPass(ctx, deps, repo)).length) deps.changed?.();
    return;
  }
  const { listing } = board;
  // What was just read may be news to the footer and the view: the trunk
  // may have moved, which no file they watch shows. A mark says so itself.
  if (!isDoctorMark(request.verb)) deps.changed?.();
  const state = (): string => {
    if (!repo) return running;
    if (!board.facts)
      return `${running}\nThe setup and the checks could not be read: ${board.failed ?? "unknown"}`;
    return `${running}\n${describeStatus(board.facts.setup, countSecrets(repo.root), board.facts.checks)}`;
  };

  if (request.verb === "init" || request.verb === "list") {
    const first = listing.items.find(
      (item) => item.kind === "live" && item.live?.fix === "setup",
    );
    say(
      deps.pi,
      `${state()}${request.verb === "list" ? `\n${doctorList(listing)}` : ""}`,
      listing.open > 0 ? "warning" : "info",
    );
    if (request.verb === "list" || !repo) return;
    if (!board.facts) {
      // Nothing is known of either file: that is no "current".
      ctx.ui.notify(
        `${said}: the setup and the checks could not be read, so nothing was set up. /orca doctor setup runs the deep pass anyway.`,
        "error",
      );
      return;
    }
    if (!first) {
      say(deps.pi, NOTHING_TO_SET_UP);
      return;
    }
    say(deps.pi, `Setting up · ${first.title}`);
    if ((await deepPass(ctx, deps, repo)).length) deps.changed?.();
    return;
  }

  const item = find(listing, request.id);
  if (request.verb === "fix" && repo && wantsSetup) {
    // The direct route to the deep pass, also when nothing is wrong with either.
    say(deps.pi, state(), item?.open ? "warning" : "info");
    if ((await deepPass(ctx, deps, repo)).length) deps.changed?.();
    return;
  }
  if (!item) {
    ctx.ui.notify(
      `${said}: no health item ${request.id}. /orca doctor lists what there is.`,
      "error",
    );
    return;
  }
  if (request.verb === "reopen") {
    deps.live?.();
    ctx.ui.notify(
      reopen(item.dir, item.id)
        ? `Open again · ${item.id}`
        : `${item.id} was neither done nor dismissed`,
      "info",
    );
    deps.changed?.();
    return;
  }
  if (item.kind === "signal") {
    ctx.ui.notify(
      `${item.id} is a signal no validator confirmed: there is nothing to fix or to mark`,
      "warning",
    );
    return;
  }
  if (request.verb === "done") {
    if (item.live) {
      ctx.ui.notify(
        `${item.id} is worked out from the repository as it is: it goes once it is fixed. /orca doctor dismiss ${item.id} hides it as it is now.`,
        "warning",
      );
      return;
    }
    deps.live?.();
    decide(item.dir, item.id, { state: "done" });
    ctx.ui.notify(
      `Done · ${item.id}. It shows again when the same cause is seen again.`,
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
    ctx.ui.notify(
      item.live
        ? `Dismissed · ${item.id}, as it is now: it shows again when that changes.`
        : `Dismissed · ${item.id}. /orca doctor reopen ${item.id} takes that back.`,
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
      ctx.ui.notify(outside ?? said, "warning");
      return;
    }
    say(deps.pi, `${state()}\nFixing ${item.id} · ${item.title}`);
    const installed = await deepPass(ctx, deps, repo, {
      cause: entry.cause,
      evidence: entry.evidence,
      improvement: entry.improvement,
    });
    // Only what was installed can have fixed it; it shows again if it did not.
    if (installed.length) {
      // What the user decided about it meanwhile, here or in another Pi, stands.
      decide(
        item.dir,
        item.id,
        {
          state: "done",
          note: `the doctor installed ${installed.map((one) => (one === "setup" ? ".orca/setup" : ".orca/checks.json")).join(" and ")}`,
        },
        undefined,
        item.decided?.at ?? null,
      );
      deps.changed?.();
    }
    return;
  }
  if (fix.route === "objective" && entry && repo && deps.create) {
    const { idea, title } = objectiveOf(entry);
    const made = await deps.create(ctx, repo, idea, title);
    if (!made) return;
    decide(
      item.dir,
      item.id,
      { state: "done", note: `objective ${made.key}` },
      undefined,
      item.decided?.at ?? null,
    );
    deps.changed?.();
    return;
  }
  say(deps.pi, describeFix(item, fix));
}
