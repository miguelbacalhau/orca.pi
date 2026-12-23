import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { bashPaths, existingFiles } from "./bash.ts";
import { discoverRules } from "./discover.ts";
import { canonicalPath, matchingGlob, resolveToolPath } from "./match.ts";
import { announceRules, registerRulesRenderer } from "./notice.ts";
import type { Rule } from "./parse.ts";
import {
  type Match,
  renderAlways,
  renderScoped,
  sentinelPaths,
} from "./render.ts";

/** The built-in tools whose `path` names one file the model is working on. */
const FILE_TOOLS = new Set(["read", "edit", "write"]);

interface ContentBlock {
  type: string;
  text?: string;
}

interface ContextMessage {
  role?: string;
  content?: unknown;
}

/** The sentinel realpaths a tool-result message carries. */
function carried(message: ContextMessage | undefined): string[] {
  if (message?.role !== "toolResult" || !Array.isArray(message.content)) {
    return [];
  }
  return (message.content as ContentBlock[]).flatMap((block) =>
    block.type === "text" && typeof block.text === "string"
      ? sentinelPaths(block.text)
      : [],
  );
}

/**
 * The realpaths of scoped rules still in the model's context. Only
 * `buildContextEntries()` counts: `getBranch()` still returns what compaction
 * summarised away. The latest compaction's `retainedTail`, where a build
 * carries one, is context too.
 */
function rebuildInjected(entries: SessionEntry[]): Set<string> {
  const injected = new Set<string>();
  for (const entry of entries) {
    const messages: ContextMessage[] =
      entry.type === "message"
        ? [entry.message as ContextMessage]
        : entry.type === "compaction"
          ? ((entry as { retainedTail?: ContextMessage[] }).retainedTail ?? [])
          : [];
    for (const message of messages) {
      for (const path of carried(message)) injected.add(path);
    }
  }
  return injected;
}

/**
 * The canonical files a tool result touched. A file tool names one, and only
 * when it succeeded. A bash command names whatever existing files its words
 * do, even when it failed: `sed -i … && make` edits the file before `make`
 * fails the call.
 */
async function touchedFiles(
  toolName: string,
  input: Record<string, unknown>,
  isError: boolean,
  cwd: string,
): Promise<string[]> {
  if (toolName === "bash") {
    const command = input.command;
    return typeof command === "string"
      ? existingFiles(bashPaths(command, cwd))
      : [];
  }
  if (isError || !FILE_TOOLS.has(toolName)) return [];
  const path = input.path ?? input.file_path;
  if (typeof path !== "string") return [];
  return [await canonicalPath(resolveToolPath(path, cwd))];
}

/** The git worktree top-level, or `cwd` outside git. */
async function worktreeTop(pi: ExtensionAPI, cwd: string): Promise<string> {
  try {
    const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
      cwd,
    });
    const top = result.stdout.trim();
    return result.code === 0 && top !== "" ? top : cwd;
  } catch {
    return cwd;
  }
}

/**
 * Claude Code's modular rules, `.claude/rules/**\/*.md`, under pi. Rules come
 * from `~/.claude/rules/` and from `.claude/rules/` in every directory from the
 * git worktree top-level down to `cwd` — not past the top-level, where an
 * Orca worktree's main checkout would apply the same rules a second time.
 *
 * A rule without `paths` frontmatter is appended to every prompt's system
 * prompt. A rule with `paths` is attached to the result of the first `read`,
 * `edit`, or `write` of a matching file, or of a `bash` command whose words
 * name one (`cat`, `sed -i`, `python3 -c "open('…')"`), so it lands in the same
 * turn, before the model acts on the file. The session log is the durable record of which
 * scoped rules the model has: `session_start`, `session_compact`, and
 * `session_tree` rebuild it from the context entries, so a rule compacted or
 * navigated away attaches again on the next matching file. A RULES line in
 * the chat says which were attached; the model never sees it.
 *
 * Not covered: `.claude/rules/` below `cwd`, `@import` inside a rule, and
 * `--no-context-files`, which an extension cannot tell apart from a project
 * with no context files.
 */
export default function rulesExtension(pi: ExtensionAPI): void {
  let always: Rule[] = [];
  let scoped: Rule[] = [];
  let injected = new Set<string>();
  registerRulesRenderer(pi);

  const rebuild = (ctx: ExtensionContext) => {
    injected = rebuildInjected(ctx.sessionManager.buildContextEntries());
  };

  pi.on("session_start", async (_event, ctx) => {
    const { rules, warnings } = await discoverRules({
      home: homedir(),
      cwd: ctx.cwd,
      top: await worktreeTop(pi, ctx.cwd),
    });
    for (const warning of warnings) ctx.ui.notify(warning, "warning");
    always = rules.filter((rule) => !rule.globs);
    scoped = rules.filter((rule) => rule.globs);
    rebuild(ctx);
  });

  pi.on("before_agent_start", (event) => {
    if (always.length === 0) return undefined;
    return { systemPrompt: event.systemPrompt + renderAlways(always) };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (scoped.length === 0) return undefined;
    const files = await touchedFiles(
      event.toolName,
      event.input,
      event.isError,
      ctx.cwd,
    );
    // No await between the check and the claim: sibling calls' handlers
    // interleave in parallel tool mode, and two matching reads must not both
    // attach a rule.
    const matches: Match[] = [];
    for (const rule of scoped) {
      if (injected.has(rule.path)) continue;
      for (const file of files) {
        const glob = matchingGlob(rule, file);
        if (glob === undefined) continue;
        injected.add(rule.path);
        matches.push({ rule, glob });
        break;
      }
    }
    if (matches.length === 0) return undefined;
    announceRules(pi, matches);
    return {
      content: [
        ...event.content,
        { type: "text", text: renderScoped(matches) },
      ],
    };
  });

  pi.on("session_compact", (_event, ctx) => rebuild(ctx));
  pi.on("session_tree", (_event, ctx) => rebuild(ctx));
}
