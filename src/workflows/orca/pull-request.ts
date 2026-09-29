import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PullRequestContextProvider } from "../../core/github/api.ts";
import { renderReport, reportSchema } from "./controller.ts";
import { archived, manifests, readJson, repository } from "./store.ts";

/**
 * What `/pr create` learns from Orca: the report of the run that produced
 * the branch being published. The deliverable branch is a durable key —
 * launch refuses a slug whose `feature/<slug>` already exists — so the run is
 * found by branch, not by this session's selection, which a worktree switch
 * clears: the newest non-archived run targeting the branch that has a
 * `report.json`. A branch no run produced, or whose run has not reached a
 * report yet, drafts from git alone. `report.json` is the durable record and
 * is rendered the way Orca renders it for `report.md`.
 */
export function orcaPullRequestContext(
  pi: ExtensionAPI,
): PullRequestContextProvider {
  return async (ctx: ExtensionContext, branch: string) => {
    const repo = await repository(pi, ctx.cwd);
    const run = manifests(repo)
      .filter((m) => m.targetRef === `refs/heads/${branch}` && !archived(m))
      .filter((m) => fs.existsSync(path.join(m.directory, "report.json")))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (run === undefined) return undefined;
    const report = readJson(
      path.join(run.directory, "report.json"),
      reportSchema,
    );
    return {
      label: `Orca run report for ${run.brief.content.title}`,
      markdown: renderReport(report),
    };
  };
}
