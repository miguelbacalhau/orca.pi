/**
 * Claude Code as a model provider of Pi's main session: Pi keeps the
 * conversation and runs every tool, and the user's own signed-in `claude`
 * answers. No `claude` starts until one of its models is asked.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessAdapter } from "../subagents/api.ts";
import type { LiveDeps } from "./live.ts";
import { CLAUDE_PROVIDER } from "./provider-id.ts";
import { createClaudeStream, type MainSession } from "./stream.ts";

/** `claude-opus-5-6` as `Opus 5.6`. */
function modelName(id: string): string {
  const [family = id, ...version] = id.replace(/^claude-/, "").split("-");
  return `${family[0]?.toUpperCase()}${family.slice(1)} ${version.join(".")}`;
}

export default function wireClaudeProvider(
  pi: ExtensionAPI,
  deps: LiveDeps = {},
): void {
  let session: MainSession = { id: undefined, cwd: process.cwd() };
  const claude = createClaudeStream(() => session, deps);
  pi.registerProvider(CLAUDE_PROVIDER, {
    name: "Claude Code",
    // Pi wants both; Claude Code uses its own login and address.
    baseUrl: "process://claude",
    apiKey: "claude-code-login",
    api: CLAUDE_PROVIDER,
    streamSimple: claude.stream,
    models: (harnessAdapter("claude").models ?? []).map((id) => ({
      id,
      name: modelName(id),
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh", max: "max" },
      input: ["text", "image"],
      // The plan pays, not the token.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // What Claude Code says of each of them (`modelUsage` of a result).
      contextWindow: 1_000_000,
      maxTokens: 32_000,
    })),
  });
  pi.on("session_start", (_event, ctx) => {
    session = { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
  });
  pi.on("session_shutdown", () => claude.close());
}
