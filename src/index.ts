import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import wireFooter from "./core/footer/index.ts";
import wireHeader from "./core/header/index.ts";
import wireMentions from "./core/mentions/index.ts";
import wireModal from "./core/modal/index.ts";
import wireRules from "./core/rules/index.ts";
import wireAgentsMode from "./modes/agents/index.ts";
import wireGit from "./modes/git/index.ts";
import wireOrcaMode from "./modes/orca/index.ts";
import wireAgents from "./session/agents/index.ts";
import wireGithub from "./session/github/index.ts";
import wireWorktrees from "./session/worktrees/index.ts";
import wireOrca from "./workflows/orca/index.ts";

/**
 * The orca.pi extension: the one entry pi loads for this repository. Every
 * core module that registers something with pi exposes a wiring function
 * (`core/<name>/index.ts`, default export `(pi: ExtensionAPI) => void`), and
 * this entry calls each one explicitly, in a fixed order. Application workflows
 * register through `workflows/<name>/index.ts` after their core dependencies,
 * and modal-editor modes (`modes/<name>/index.ts`, the second explicitly wired
 * directory beside `core/`) after the workflows they may consume. There is no
 * runtime discovery of any of these directories. Pure library modules (`core/picker`,
 * `core/menu`, `core/command`, `core/subagents`, and the like) have no wiring
 * function and appear nowhere here; they are reached only through their `api.ts`.
 *
 * Ordering rule: modules that only register commands, tools, or handlers go
 * first, then workflows, then modes; the modal substrate goes last, because
 * its `session_start` wiring adopts whatever editor factory is already in the
 * slot as its delegation base, so any future module that installs an editor
 * must be wired before it. `index.test.ts` pins this exact sequence; extend it
 * whenever a wiring line is added here.
 */
export default function orcaExtension(pi: ExtensionAPI): void {
  wireFooter(pi);
  wireHeader(pi);
  wireMentions(pi);
  wireRules(pi);
  wireWorktrees(pi);
  wireGithub(pi);
  wireAgents(pi);
  wireOrca(pi);
  wireGit(pi);
  wireOrcaMode(pi);
  wireAgentsMode(pi);
  wireModal(pi);
}
