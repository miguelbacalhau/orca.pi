import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PullRequestContextProvider } from "../../core/github/api.ts";
import { renderReport, reportSchema } from "./controller.ts";
import { activeRun } from "./session.ts";
import { readJson, repository } from "./store.ts";

/**
 * What `/pr create` learns from Orca: the selected run's report, when the
 * session has a run selected and that run targets the branch being
 * published. The selection is session state, so a session with none, or
 * one whose run is for another branch, drafts from git alone; a selected
 * run that has not reached a report yet is the same, since there is no
 * outcome to describe. `report.json` is the durable record and is rendered
 * the way Orca renders it for `report.md`.
 */
export function orcaPullRequestContext(
  pi: ExtensionAPI,
): PullRequestContextProvider {
  return async (ctx: ExtensionContext, branch: string) => {
    const repo = await repository(pi, ctx.cwd);
    const run = activeRun(ctx, repo);
    if (run === undefined) return undefined;
    if (run.targetRef !== `refs/heads/${branch}`) return undefined;
    const file = path.join(run.directory, "report.json");
    if (!fs.existsSync(file)) return undefined;
    const report = readJson(file, reportSchema);
    return {
      label: `Orca run report for ${run.brief.content.title}`,
      markdown: renderReport(report),
    };
  };
}
