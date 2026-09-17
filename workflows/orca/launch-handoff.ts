import { randomUUID } from "node:crypto";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

/** One live launch approval crossing a session replacement, never restored from disk. */
export interface LaunchHandoff {
  repository: string;
  runId: string;
  sessionId: string;
  stage: "waiting" | "claimed" | "switching" | "start";
  receiver?: {
    sessionId: string;
    enter: (token: string, ctx: ExtensionCommandContext) => Promise<void>;
  };
}

// Like the worktree command dispatcher, this must survive extension re-imports.
// Only the live approval path creates a capability; restoring a run cannot create one.
const key = Symbol.for("orca.pi/launch-handoffs");
const holder = globalThis as typeof globalThis & {
  [key: symbol]: Map<string, LaunchHandoff> | undefined;
};
holder[key] ??= new Map<string, LaunchHandoff>();
const handoffs = holder[key];
const prefix = "--launch=";

export function createHandoff(value: LaunchHandoff): string {
  const token = randomUUID();
  handoffs.set(token, value);
  return token;
}
export function handoffCommand(token: string): string {
  return `/orca:new ${prefix}${token}`;
}
export function handoffToken(args: string): string | undefined {
  return args.startsWith(prefix) ? args.slice(prefix.length) : undefined;
}
export function getHandoff(token: string): LaunchHandoff | undefined {
  return handoffs.get(token);
}
export function dropHandoff(token: string): void {
  handoffs.delete(token);
}
/** A freshly wired instance offers its controller, but restoration never starts work. */
export function bindHandoffs(
  repository: string,
  sessionId: string,
  enter: NonNullable<LaunchHandoff["receiver"]>["enter"],
): void {
  for (const handoff of handoffs.values()) {
    if (handoff.stage === "switching" && handoff.repository === repository)
      handoff.receiver = { sessionId, enter };
  }
}
