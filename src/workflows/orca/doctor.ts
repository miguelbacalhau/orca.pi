import * as fs from "node:fs";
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
import { confirm } from "../../core/modal/api.ts";
import { errorMessage } from "../../core/notice/api.ts";
import {
  countSecrets,
  installSetup,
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
import { approveDocument } from "./approval.ts";
import { resolveModels } from "./config.ts";
import { validate } from "./contracts.ts";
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
    report: Type.Object(
      {
        whatItDoes: Type.String(),
        excluded: Type.String(),
        warmCost: Type.String(),
        concurrency: Type.String(),
        secretsExpected: Type.String(),
        openQuestions: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type DoctorAnswer = Static<typeof doctorSchema>;

/** Verification failures the loop sends back for revision before it stops. */
export const REPAIR_ROUNDS = 2;

/** What one deep pass produced. Nothing here has touched `.orca/setup`. */
export interface Diagnosis {
  answer: DoctorAnswer;
  /** The last verification; undefined when the agent was undetermined. */
  verification: Verification | undefined;
  /** How many revision requests the agent received. */
  repairs: number;
  /** The trunk the candidate was verified at. */
  trunk: string | undefined;
}

export interface DeriveOptions {
  agent: StageRunner;
  exec: Exec;
  /** The user's answer to a previous pass's open questions. */
  answer?: string;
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
 * candidate; this code proves each candidate with `verifySetup` and sends
 * a failure back as a revision request, at most `REPAIR_ROUNDS` times.
 * The agent never executes anything, so the verification in the result is
 * our evidence, not its report. Installs nothing.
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
    const model = resolveModels(ctx, repo).tools.doctor;
    const task = {
      repositoryRoot: repo.root,
      trunk: trunk ?? null,
      worktree: cwd,
      currentSetup: current,
      status,
      secrets: describeSecrets(countSecrets(repo.root)),
      ...(options.answer ? { userAnswer: options.answer } : {}),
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
              stage: "doctor",
              schema: doctorSchema,
              prompt,
              options: {
                prompt,
                cwd,
                storageRoot: path.join(directory, "agents"),
                ...(model.model === null ? {} : { model: model.model }),
                ...(model.thinking === null
                  ? {}
                  : { thinking: model.thinking }),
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
        };
      verification = await verifySetup(exec, repo.root, answer.candidate, {
        check: answer.check,
        trunk,
        signal: scope.signal,
        timeoutMs: options.timeoutMs,
      });
      if (verified(verification) || repairs === REPAIR_ROUNDS)
        return { answer, verification, repairs, trunk };
      revision = {
        instruction:
          "Your candidate failed verification in a throwaway worktree. Revise it to fix what this evidence shows, or answer undetermined and explain in the report why the sources disagree with the repository.",
        previousCandidate: answer.candidate,
        previousCheck: answer.check,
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
  return `${setup}\n.orca/secrets: ${describeSecrets(secrets)}`;
}

/**
 * The `Provisioning:` line a launch summary and the research context carry.
 * A missing, unstamped, or drifted script warns and never blocks.
 */
export function provisioningLine(status: SetupStatus): string {
  switch (status.state) {
    case "current":
      return `Provisioning: current (verified ${status.header.verified?.split(" ")[0] ?? "-"})`;
    case "absent":
      return "! Provisioning: absent — worktrees get tracked files only. Run /orca doctor.";
    case "unstamped":
      return "! Provisioning: unstamped — .orca/setup runs, but nothing checks it against the repository. Run /orca doctor.";
    case "drifted":
      return `! Provisioning: drifted — changed since .orca/setup was derived: ${status.changed.join(", ") || "its sources"}. Run /orca doctor.`;
  }
}

/** `provisioningLine` for the repository at `root`; never throws, since it only informs. */
export async function provisioningSummary(
  exec: Exec,
  root: string,
  trunk?: string,
): Promise<string> {
  try {
    return provisioningLine(await setupStatus(exec, root, trunk));
  } catch (error) {
    return `! Provisioning: unknown — ${errorMessage(error)}`;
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
  ]
    .map(([title, body]) => `### ${title}\n\n${body.trim() || "None."}`)
    .join("\n\n");
}

/**
 * The approval's summary and full document. The candidate is shown
 * verbatim, as a diff against the installed body when one exists.
 */
export function renderDiagnosis(
  diagnosis: Diagnosis,
  current: string | null,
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
        ]
      : []),
  ].join("\n\n");
  return { summary, details };
}

/** The single-line `verified:` record the header keeps. */
function verifiedRecord(diagnosis: Diagnosis): string {
  const v = diagnosis.verification;
  if (v === undefined) return "-";
  const check = diagnosis.answer.check;
  return `rc=${v.rc} check_rc=${v.checkRc ?? "-"} seconds=${v.seconds}${check ? ` check=${JSON.stringify(check.replace(/\s+/g, " "))}` : ""}`;
}

export interface DoctorCommandDeps {
  pi: ExtensionAPI;
  agent: StageRunner;
  scopes?: Set<ExecutionScope>;
}

/**
 * `/orca init` and `/orca doctor`: one implementation, two wordings. Shows
 * the provisioning state and the secrets count, offers the deep pass with
 * its cost, and installs a verified candidate only after the user approves
 * it. An undetermined pass shows its open questions and runs again with
 * the user's answer.
 */
export async function runDoctor(
  ctx: ExtensionContext,
  deps: DoctorCommandDeps,
  mode: "init" | "doctor",
): Promise<void> {
  const location = await locateRepo(deps.pi, ctx.cwd);
  if (location.kind === "none") {
    ctx.ui.notify(
      `/orca ${mode}: ${location.reason}${location.convertible ? "" : "; /worktree init converts a checkout or clones a url"}`,
      "warning",
    );
    return;
  }
  const repo = await repository(deps.pi, ctx.cwd);
  const status = await setupStatus(deps.pi, repo.root);
  orcaNotice(
    deps.pi,
    describeStatus(status, countSecrets(repo.root)),
    status.state === "current" ? "info" : "warning",
  );
  const offer =
    mode === "init"
      ? "Set up worktree provisioning now? The doctor derives .orca/setup from this repository's own evidence."
      : "Run the doctor's deep pass? It re-derives .orca/setup from this repository's own evidence.";
  const go = await confirm(
    ctx,
    mode === "init" ? "Worktree provisioning" : "Orca doctor",
    `${offer}\nIt creates a throwaway worktree, runs a candidate install in it, removes it, and takes a few minutes. Nothing is installed without your approval.`,
  );
  if (!go) return;
  let answer: string | undefined;
  for (;;) {
    orcaNotice(deps.pi, "Doctor deriving worktree provisioning…");
    const diagnosis = await deriveSetup(ctx, repo, {
      agent: deps.agent,
      exec: deps.pi,
      answer,
      scopes: deps.scopes,
    });
    const file = setupFile(repo.root);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const rendered = renderDiagnosis(diagnosis, current);
    const reportFile = path.join(repo.storage, "doctor", "report.md");
    atomicText(reportFile, `${rendered.details}\n`);
    if (diagnosis.answer.outcome === "undetermined") {
      orcaNotice(
        deps.pi,
        `The doctor could not derive a script it would stand behind.\n${diagnosis.answer.report.openQuestions.trim() || "No open questions given."}\nReport: ${reportFile}`,
        "warning",
      );
      const reply = await ctx.ui.input(
        "Answer the doctor's open questions to run it again (empty stops)",
        "What do you run in a fresh clone before you can build?",
      );
      if (!reply?.trim()) {
        orcaNotice(deps.pi, `Nothing installed. Report: ${reportFile}`);
        return;
      }
      answer = reply.trim();
      continue;
    }
    const verification = diagnosis.verification;
    if (verification === undefined || !verified(verification)) {
      orcaNotice(
        deps.pi,
        `The candidate still fails verification after ${REPAIR_ROUNDS} repair rounds; nothing installed.\n${verification ? renderVerification(verification) : ""}\nReport: ${reportFile}`,
        "warning",
      );
      return;
    }
    const approved = await approveDocument(
      deps.pi,
      ctx,
      "Install worktree provisioning",
      rendered.summary,
      {
        details: rendered.details,
        labels: {
          accept: "Install",
          decline: "Decline",
          details: "Full report",
        },
      },
    );
    if (!approved) {
      orcaNotice(deps.pi, `Nothing installed. Report: ${reportFile}`);
      return;
    }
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
    orcaNotice(
      deps.pi,
      `Installed ${file} (fingerprint ${fingerprint.slice(0, 12)}). New worktrees are provisioned with it.${diagnosis.answer.report.secretsExpected.trim() ? `\nSecrets it expects, to add under ${path.join(repo.root, ".orca", "secrets")}:\n${diagnosis.answer.report.secretsExpected.trim()}` : ""}`,
      "success",
    );
    return;
  }
}
