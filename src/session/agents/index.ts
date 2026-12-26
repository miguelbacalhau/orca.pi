import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerNotices } from "../../core/notice/api.ts";
import { registerSource } from "../../core/notifications/api.ts";
import {
  type MainRecording,
  openMainRecording,
  pruneLiveAgents,
} from "../../core/subagents/api.ts";
import { refreshLogRoot, setMainRecording } from "./logs.ts";
import { AGENTS, AGENTS_NOTICE, failures, watchFailures } from "./notice.ts";
import { sessionIdOf } from "./spawn.ts";

/** The live events a session's own recording keeps. */
const RECORDED = [
  "message_end",
  "tool_execution_end",
  "session_compact",
  "session_compact_failed",
] as const;

function sessionFileOf(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionFile() ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Tells the user: in the UI where there is one, else on stderr, since pi's
 * `notify` does nothing in a headless mode and a recording that stopped
 * must not go unsaid there.
 */
function warn(ctx: ExtensionContext, message: string): void {
  if (ctx.hasUI) {
    try {
      ctx.ui.notify(message, "warning");
      return;
    } catch {
      // A UI that cannot be told: stderr it is.
    }
  }
  try {
    process.stderr.write(`orca: ${message}\n`);
  } catch {
    // Nowhere left to say it.
  }
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Session module of the orca.pi extension: this session's subagents and its
 * recordings. On every `session_start`, in any mode, it makes the session
 * the live registry's current one, dropping the settled agents of the
 * session just left (the registry outlives the re-import, so nothing else
 * would); resolves the log root from git; and opens this session instance's
 * own recording there, which `session_shutdown` closes. That recording
 * holds only what the instance sees happen: nothing is read back from pi's
 * session, so a reload, a resume or a fork adds no earlier turn to any
 * recording. A recording that cannot be opened, written or ended is said
 * once, in the UI or, headless, on stderr. A subagent of this session that
 * failed is a notification in a terminal (`failures`), and no line in its
 * chat. A session that is read over RPC, as an objective's is by its hub,
 * has no such list: there the chat says it (`watchFailures`).
 */
export default function agentsExtension(pi: ExtensionAPI): void {
  registerNotices(pi, AGENTS_NOTICE, AGENTS);
  let unwatch: (() => void) | undefined;
  let main: MainRecording | undefined;
  let failed = false;
  /** Moves on every start and shutdown: a start that awaited across one is stale. */
  let generation = 0;

  const close = (ctx: ExtensionContext): void => {
    const recording = main;
    main = undefined;
    setMainRecording(undefined);
    try {
      recording?.close();
    } catch (error) {
      // The file is closed either way, but without its `session.end` the
      // recording reads as running for good: say so, unless a failed write
      // was reported already.
      if (!failed)
        warn(ctx, `Ending this session's recording failed: ${text(error)}`);
    }
  };

  pi.on("session_start", async (event, ctx) => {
    const sessionId = sessionIdOf(ctx) ?? "";
    pruneLiveAgents(sessionId);
    close(ctx);
    failed = false;
    const started = ++generation;
    let root: string;
    try {
      root = await refreshLogRoot(pi, ctx.cwd);
    } catch (error) {
      if (started === generation)
        warn(ctx, `This session is not recorded: ${text(error)}`);
      return;
    }
    // The session shut down, or started again, while git was being asked:
    // this instance is gone and opens nothing.
    if (started !== generation) return;
    try {
      const file = sessionFileOf(ctx);
      main = openMainRecording(root, {
        cwd: ctx.cwd,
        ...(ctx.model
          ? { model: `${ctx.model.provider}/${ctx.model.id}` }
          : {}),
        ...(ctx.thinkingLevel ? { thinking: ctx.thinkingLevel } : {}),
        session: {
          id: sessionId,
          ...(file === undefined ? {} : { file }),
          reason: event.reason,
        },
      });
      setMainRecording(main.id);
    } catch (error) {
      warn(ctx, `This session is not recorded: ${text(error)}`);
    }
    if (!ctx.hasUI) return;
    unwatch?.();
    // Only a terminal has the list, and the view that opens or dismisses one.
    unwatch =
      ctx.mode === "tui"
        ? registerSource(failures(sessionId))
        : watchFailures(pi, sessionId);
  });

  for (const name of RECORDED) {
    // One signature for the four: each is an event object with a `type`.
    (pi.on as (event: string, handler: Handler) => void)(name, (event, ctx) => {
      if (main === undefined || failed) return;
      try {
        main.event(event);
      } catch (error) {
        failed = true;
        warn(ctx, `Recording this session failed: ${text(error)}`);
      }
    });
  }

  pi.on("session_shutdown", (_event, ctx) => {
    generation++;
    unwatch?.();
    unwatch = undefined;
    close(ctx);
  });
}

type Handler = (event: unknown, ctx: ExtensionContext) => void;
