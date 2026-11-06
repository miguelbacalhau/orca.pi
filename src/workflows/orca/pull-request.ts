import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  PullRequestAnswer,
  PullRequestContextProvider,
} from "../../session/github/api.ts";
import { type Report, renderRunReport, reportSchema } from "./controller.ts";
import { renderReport } from "./documents.ts";
import type { Objective } from "./objective.ts";
import {
  loadObjective,
  loadRecords,
  type ObjectiveRecords,
  objectiveKeys,
} from "./objective-store.ts";
import { type Repository, readJson, repository, runEntries } from "./store.ts";

/**
 * What `/pr create` learns from Orca about the branch being published.
 *
 * An objective's branch `feature/<slug>` comes first: the newest objective
 * not archived on that branch drafts from its outcome, its decided
 * decisions and `report.md`, and refuses while a phase is pending, active
 * or blocked (or no plan is installed), since the branch does not hold the
 * objective yet. The branch is a durable key — `/orca new` refuses a slug
 * whose branch exists — so it is found by branch, not by the session's
 * pointer, which a worktree switch clears.
 *
 * Any other branch is looked up among runs of the older flow: the newest
 * non-archived run targeting it that has a `report.json`, rendered the way
 * Orca renders `report.md`; a run whose records or report do not read is
 * skipped for the next candidate. A branch neither produced drafts from git
 * alone.
 */
export function orcaPullRequestContext(
  pi: ExtensionAPI,
): PullRequestContextProvider {
  return async (ctx: ExtensionContext, branch: string) => {
    const repo = await repository(pi, ctx.cwd);
    return objectiveContext(repo, branch) ?? runContext(repo, branch);
  };
}

/** The newest objective not archived whose branch is `branch`. */
function objectiveOn(repo: Repository, branch: string): string | undefined {
  for (const key of objectiveKeys(repo).reverse()) {
    let objective: Objective;
    try {
      objective = loadObjective(repo, key);
    } catch {
      continue;
    }
    if (objective.branch === branch && !objective.archive) return key;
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
    .join(
      ", ",
    )}. Build or replan it first (/orca loop, /orca run, /orca plan).`;
}

/** The drafting document of a finished objective: outcome, decisions, report. */
export function objectiveDocument(records: ObjectiveRecords): string {
  const { objective, decisions } = records;
  const list = (entries: readonly string[]) =>
    entries.length ? entries.map((e) => `- ${e}`).join("\n") : "None.";
  const decided = decisions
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
    renderReport(records.report, records).replace(/^# /, "## "),
  ].join("\n");
}

function objectiveContext(
  repo: Repository,
  branch: string,
): PullRequestAnswer | undefined {
  const key = objectiveOn(repo, branch);
  if (key === undefined) return undefined;
  const records = loadRecords(repo, key);
  const refusal = pullRequestRefusal(records);
  if (refusal !== undefined) return { refusal };
  return {
    label: `Orca objective ${records.objective.title}`,
    markdown: objectiveDocument(records),
  };
}

function runContext(
  repo: Repository,
  branch: string,
): PullRequestAnswer | undefined {
  const candidates = runEntries(repo)
    .flatMap((entry) =>
      entry.kind === "run" &&
      !entry.archived &&
      entry.manifest.targetRef === `refs/heads/${branch}`
        ? [entry.manifest]
        : [],
    )
    .filter((m) => fs.existsSync(path.join(m.directory, "report.json")))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const run of candidates) {
    let report: Report;
    try {
      report = readJson(path.join(run.directory, "report.json"), reportSchema);
    } catch {
      continue;
    }
    return {
      label: `Orca run report for ${run.brief.content.title}`,
      markdown: renderRunReport(run, report),
    };
  }
  return undefined;
}
