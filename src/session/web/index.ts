import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { endCallsWithSession } from "../agents/api.ts";
import { webResearch } from "./research.ts";

/**
 * Session module of the orca.pi extension: the web for the session's model.
 * It registers `web_research` in every session that loads the extension,
 * the hub's, an objective's and a plain Pi's alike: none of their models
 * has a web tool of its own, and a subagent, which loads no extension,
 * never gets this one. A question still running when the session ends or the
 * process quits is stopped with it, and none starts after that.
 */
export default function webExtension(pi: ExtensionAPI): void {
  const { tool, calls } = webResearch(pi);
  pi.registerTool(tool);
  endCallsWithSession(pi, calls);
}
