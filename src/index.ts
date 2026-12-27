import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import wireAnswers from "./core/answers/index.ts";
import wireClaudeProvider from "./core/claude-provider/index.ts";
import wireFiles from "./core/files/index.ts";
import wireFooter from "./core/footer/index.ts";
import wireHeader from "./core/header/index.ts";
import wireMentions from "./core/mentions/index.ts";
import wireModal from "./core/modal/index.ts";
import wireNotifications from "./core/notifications/index.ts";
import wireRules from "./core/rules/index.ts";
import wireShell from "./core/shell/index.ts";
import wireSkills from "./core/skills/index.ts";
import wireThinking from "./core/thinking/index.ts";
import wireAgentsMode from "./modes/agents/index.ts";
import wireDiscuss from "./modes/discuss/index.ts";
import wireGit from "./modes/git/index.ts";
import wireHealthMode from "./modes/health/index.ts";
import wireNotificationsMode from "./modes/notifications/index.ts";
import wireObjMode from "./modes/obj/index.ts";
import wireAgents from "./session/agents/index.ts";
import wireGitCommand from "./session/git/index.ts";
import wireGithub from "./session/github/index.ts";
import wireOrigin from "./session/origin/index.ts";
import wireSpawn from "./session/spawn/index.ts";
import wireVersion from "./session/version/index.ts";
import wireWeb from "./session/web/index.ts";
import wireWorktrees from "./session/worktrees/index.ts";
import wireOrca from "./workflows/orca/index.ts";

/**
 * The orca.pi extension: the one entry pi loads for this repository. Every
 * module that registers something with pi exposes a wiring function
 * (`<layer>/<name>/index.ts`, default export `(pi: ExtensionAPI) => void`),
 * and this entry calls each one explicitly, in a fixed order that follows
 * the layers: the registering core modules, then the session modules
 * (`session/<domain>`, which own the read models everything above reads),
 * then application workflows (`workflows/<name>`), then modal-editor modes
 * (`modes/<name>`). There is no runtime discovery of any of these
 * directories. Pure library modules (`core/worktree`, `core/github`,
 * `core/picker`, `core/subagents`, and the like) have no wiring function and
 * appear nowhere here; they are reached only through their `api.ts`.
 *
 * Within one pi event, handlers run in this order, so a session module's
 * `session_start` fills its read model before a workflow or mode reads it.
 * The modal substrate goes last, because its `session_start` wiring adopts
 * whatever editor factory is already in the slot as its delegation base, so
 * any future module that installs an editor must be wired before it.
 * `index.test.ts` pins this exact sequence; extend it whenever a wiring line
 * is added here.
 */
export default function orcaExtension(pi: ExtensionAPI): void {
  wireFooter(pi);
  wireHeader(pi);
  wireAnswers(pi);
  wireMentions(pi);
  wireRules(pi);
  wireSkills(pi);
  wireShell(pi);
  wireFiles(pi);
  wireThinking(pi);
  wireClaudeProvider(pi);
  wireNotifications(pi);
  wireWorktrees(pi);
  wireGithub(pi);
  wireGitCommand(pi);
  wireAgents(pi);
  wireOrigin(pi);
  wireVersion(pi);
  wireWeb(pi);
  wireSpawn(pi);
  wireOrca(pi);
  wireDiscuss(pi);
  wireGit(pi);
  wireObjMode(pi);
  wireAgentsMode(pi);
  wireHealthMode(pi);
  wireNotificationsMode(pi);
  wireModal(pi);
}
