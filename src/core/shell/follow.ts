import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Renderers } from "./call.ts";
import type { CallGroups } from "./groups.ts";
import { type CallKind, SessionCalls } from "./session.ts";

/**
 * The calls of one kind in Pi's own chat, by reply, for whoever draws their
 * rows: read from each session as it begins, anew when `/tree` moves through
 * it, and told whether the model works.
 */
export function followCalls(
  pi: Pick<ExtensionAPI, "on">,
  kind: CallKind,
): SessionCalls {
  const calls = new SessionCalls(kind);
  pi.on("session_start", (_event, ctx) => calls.attach(ctx.sessionManager));
  pi.on("session_tree", () => calls.reread());
  pi.on("tool_execution_start", (event) => calls.ran(event.toolCallId));
  pi.on("agent_start", () => calls.setRunning(true));
  pi.on("agent_end", () => calls.setRunning(false));
  return calls;
}

/**
 * Draws the calls of some tools, with those that `kind` counts as one row for
 * a reply. Another extension may draw a tool, or some of its calls: each call
 * is its reply's only while its own row is drawn here (`ReplyCalls`).
 */
export function drawCalls(
  pi: Pick<ExtensionAPI, "on" | "registerToolRenderer">,
  kind: CallKind,
  draw: <R extends Renderers>(name: string, base: R, groups: CallGroups) => R,
): void {
  const calls = followCalls(pi, kind);
  pi.registerToolRenderer((name, next) => {
    const base = next();
    return base && draw(name, base, calls);
  });
}
