import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import wireFooter from "./core/footer/index.ts";
import wireGit from "./core/git/index.ts";
import wireGithub from "./core/github/index.ts";
import wireModal from "./core/modal/index.ts";
import wireSubagents from "./core/subagents/index.ts";
import wireWorktree from "./core/worktree/index.ts";
import wireOrca from "./workflows/orca/index.ts";

/**
 * The orca.pi extension: the one entry pi loads for this repository. Every
 * core module that registers something with pi exposes a wiring function
 * (`core/<name>/index.ts`, default export `(pi: ExtensionAPI) => void`), and
 * this entry calls each one explicitly, in a fixed order. Application workflows
 * register through `workflows/<name>/index.ts` after their core dependencies.
 * There is no runtime discovery of either directory. Pure library modules (`core/picker`,
 * `core/menu`, `core/command`) have no wiring function and appear nowhere here; they are
 * reached only through their `api.ts`.
 *
 * Ordering rule: modules that only register commands, tools, or handlers go
 * first; the modal substrate goes last, because its `session_start` wiring
 * adopts whatever editor factory is already in the slot as its delegation
 * base, so any future module that installs an editor must be wired before
 * it. `index.test.ts` pins this exact sequence; extend it whenever a wiring
 * line is added here.
 */
export default function orcaExtension(pi: ExtensionAPI): void {
  wireSubagents(pi);
  wireWorktree(pi);
  wireGithub(pi);
  wireGit(pi);
  wireFooter(pi);
  wireOrca(pi);
  wireModal(pi);
}
