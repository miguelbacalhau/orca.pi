import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  PullRequestAnswer,
  PullRequestContextProvider,
} from "../../session/github/api.ts";
import { renderReport } from "./documents.ts";
import { atTip, inForce, type Objective, verdict } from "./objective.ts";
import {
  loadObjective,
  type ObjectiveRecords,
  objectiveKeys,
  readableRecords,
  unreadableObjective,
  withRecords,
} from "./objective-store.ts";
import { type Repository, repository } from "./store.ts";

/**
 * What `/git pr create` learns from Orca about the branch being published.
 *
 * An objective's branch `feature/<slug>` comes first: the newest objective
 * not archived on that branch drafts from its outcome, its decided
 * decisions and `report.md`, and refuses while a phase is pending, active
 * or blocked (or no plan is installed), since the branch does not hold the
 * objective yet. The branch is a durable key — `/obj new` refuses a slug
 * whose branch exists — so it is found by branch, not by the session's
 * pointer, which a worktree switch clears.
 */
export function orcaPullRequestContext(
  pi: ExtensionAPI,
  verify?: (
    ctx: ExtensionContext,
    repo: Repository,
    key: string,
  ) => Promise<void>,
): PullRequestContextProvider {
  return async (ctx: ExtensionContext, branch: string) => {
    const repo = await repository(pi, ctx.cwd);
    const found = objectiveOn(repo, branch);
    if (!found) return;
    if ("refusal" in found) return { refusal: found.refusal };
    const { key } = found;
    try {
      // Every record, not only the ones the document shows.
      const before = readableRecords(repo, key);
      const refusal = pullRequestRefusal(before);
      if (refusal) return { refusal };
      const cwd = before.objective.worktree;
      const result = await pi.exec(
        "git",
        ["rev-parse", "--verify", `refs/heads/${branch}`],
        { cwd },
      );
      if (result.code !== 0)
        return { refusal: "Cannot read the objective tip" };
      const tip = result.stdout.trim();
      const clean = await pi.exec(
        "git",
        ["status", "--porcelain", "--untracked-files=all"],
        { cwd },
      );
      // Read again once nothing is left to await, under the records lock:
      // the refusal, the verdict and the document beside it are of one
      // snapshot, the records as they are when this answers.
      return withRecords(repo, key, (): PullRequestAnswer => {
        const records = atTip(readableRecords(repo, key), tip);
        const changed = pullRequestRefusal(records);
        if (changed) return { refusal: changed };
        const state = verdict(records.report, records.verification);
        const canVerify =
          verify &&
          clean.code === 0 &&
          !clean.stdout &&
          ["stale", "pending"].includes(state);
        return {
          label: `Orca objective ${records.objective.title}`,
          markdown: objectiveDocument(records),
          delivery: {
            tip,
            verdict: state,
            objective: key,
            ...(canVerify ? { verify: () => verify(ctx, repo, key) } : {}),
          },
        };
      });
    } catch (error) {
      return {
        refusal: `Cannot establish objective delivery: ${String(error)}`,
      };
    }
  };
}

/**
 * The newest objective not archived whose branch is `branch`. One that
 * does not read (another version, an unknown shape, a corrupt file) cannot
 * say whether its delivery holds, so it refuses publication rather than
 * letting the branch through unchecked.
 */
function objectiveOn(
  repo: Repository,
  branch: string,
): { key: string } | { refusal: string } | undefined {
  for (const key of objectiveKeys(repo).reverse()) {
    let objective: Objective;
    try {
      objective = loadObjective(repo, key);
    } catch {
      const unreadable = unreadableObjective(repo, key);
      if (unreadable && unreadable.branch === branch && !unreadable.archived)
        return {
          refusal: `Cannot establish objective delivery: ${unreadable.refusal}`,
        };
      continue;
    }
    if (objective.branch === branch && !objective.archive) return { key };
  }
  return undefined;
}

/** Why `records` cannot be published yet, if it cannot. */
export function pullRequestRefusal(
  records: ObjectiveRecords,
): string | undefined {
  const { objective, plan } = records;
  if (!plan)
    return `objective ${objective.title} has no plan installed; nothing on ${objective.branch} is built yet`;
  const unfinished = plan.phases.filter((p) => p.state !== "done");
  if (!unfinished.length) return undefined;
  return `objective ${objective.title} is not finished: ${unfinished
    .map(
      (p) =>
        `${p.id} ${p.state}${p.state === "blocked" ? ` on ${p.blockedOn}` : ""}`,
    )
    .join(", ")}. Finish it first with /obj start.`;
}

/** The drafting document of a finished objective: outcome, decisions, report. */
export function objectiveDocument(records: ObjectiveRecords): string {
  const { objective, decisions, report } = records;
  const list = (entries: readonly string[]) =>
    entries.length ? entries.map((e) => `- ${e}`).join("\n") : "None.";
  const decided = inForce(decisions)
    .filter((d) => d.state === "decided")
    .map(
      (d) =>
        `${d.id}: ${d.question} → ${d.decision}${d.why ? ` (${d.why})` : ""}`,
    );
  return [
    `# Objective: ${objective.title}\n`,
    `## Outcome\n\n${objective.outcome || "Not written."}\n`,
    `## Requirements\n\n${list(objective.requirements.map((r) => `${r.id}: ${r.text}`))}\n`,
    `## Non-goals\n\n${list(objective.nonGoals)}\n`,
    `## Decided decisions\n\n${list(decided)}\n`,
    // Without the phases' commits: a rebase leaves their ids on no branch.
    renderReport(
      { ...report, phases: report.phases.map(({ commit: _, ...p }) => p) },
      // What was decided is listed above, and its reader changes none of it here.
      {
        ...records,
        decisions: inForce(decisions).map(({ own: _, ...d }) => d),
        lastBuild: undefined,
      },
    ).replace(/^# /, "## "),
  ].join("\n");
}
