import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { modeByName } from "../modal/api.ts";
import { createHeader, type HeaderHint } from "./component.ts";

/** Normal-mode keys worth knowing, in the order they are listed. */
const MODES: Array<[mode: string, description: string]> = [
  ["orca", "objectives"],
  ["git", "git and worktrees"],
  ["cmd", "commands"],
  ["insert", "insert"],
];

/**
 * Read the keys from the modal registry at render time, so a rebound or
 * missing mode never shows a stale hint.
 */
function hints(): HeaderHint[] {
  const keys = MODES.flatMap(([mode, description]) => {
    const key = modeByName(mode)?.entryKey;
    return key === undefined ? [] : [{ key, description }];
  });
  return [...keys, { key: ":obj new", description: "start an objective" }];
}

/** Replace pi's startup header with the orca greeting in each new session. */
export default function headerExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setHeader((tui, theme) =>
      createHeader(theme, VERSION, hints, () => tui.terminal.rows),
    );
  });
}
