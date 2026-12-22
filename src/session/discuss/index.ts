import * as fs from "node:fs";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { defineCommand, noArgs } from "../../core/command/api.ts";
import { setStatusColor } from "../../core/footer/api.ts";
import { registerSlashAlias, withdrawQuestions } from "../../core/modal/api.ts";
import { policyAllows, policyLists } from "../../core/policy/api.ts";
import {
  changes,
  DISCUSS_STATE,
  type Discussion,
  type DiscussState,
  discussPolicy,
  lastState,
  stateOf,
  store,
} from "./store.ts";

/** The message that tells the model the mode is on, or over. */
const DISCUSS_MESSAGE = "discuss:context";

const ON = `Discuss mode is on. The user wants to talk through ideas and problems with you: change nothing.

- You can read and search files with read, grep, find and ls. With an objective loaded, you can also read its records (obj_context, and obj_update with read only) and put a closed question to the user (obj_ask).
- Every other tool is refused, and so are the user's own commands that change something. Do not try them and do not look for a way around. Where other instructions tell you to research, record, plan or build, that waits until discuss mode ends.
- A build that was already running goes on, and its questions go to the user.
- When an idea is worth keeping, say so: the user can run /obj draft to have it written up for their approval, or /discuss off to end discuss mode.`;

const OFF =
  "Discuss mode is over. The tools you had before are back and changes are allowed again, as the user asks for them.";

const message = (on: boolean) => ({
  customType: DISCUSS_MESSAGE,
  content: on ? ON : OFF,
  display: false,
  details: { on },
});

/** Whether the last thing the model's context says about the mode is that it is on. */
function heard(ctx: ExtensionContext): boolean {
  const last = ctx.sessionManager
    .buildSessionProjection()
    .messages.findLast(
      (m) => m.role === "custom" && m.customType === DISCUSS_MESSAGE,
    ) as { details?: { on?: boolean } } | undefined;
  return last?.details?.on === true;
}

/**
 * Session module of the orca.pi extension: discuss mode, a policy for this pi
 * session that blocks changes. `/discuss` (`:discuss`) turns it on and
 * `/discuss off` turns it off; the footer says it is on for as long as it is.
 *
 * Every tool call, a nested one too, passes the `tool_call` handler, which
 * refuses what `discussPolicy` does not allow. The active tools are narrowed
 * to match only so the model does not see what it cannot call. `!` lines are
 * refused here; a command of ours that changes something runs in
 * `runChange`, which refuses it.
 *
 * Nothing that began before the mode goes on inside it: entering is refused
 * while such a command runs, and stops the model's turn and waits for its
 * tool calls to settle first. A build or a spike that was started goes on.
 *
 * This module is wired before all others, because `session_start` handlers run
 * one after another and none of ours may wait or dispatch while the mode is
 * not known yet; the one here never waits.
 *
 * The mode belongs to the session, not to a branch of it: the last state
 * entry in the file counts, wherever `/tree` goes, and a fork takes it from
 * the session it leaves, whose entry its own branch may not reach.
 */
export default function discussExtension(pi: ExtensionAPI): void {
  /** Tell the model on its next run, whatever its context already says. */
  let again = false;
  /** The tools registered when the mode was entered or restored. */
  let known = new Set<string>();
  /** Tools registered, and so activated, since: they are active after it too. */
  const late = new Set<string>();
  /** The `/discuss` that waits for work to settle: lets it go without entering. */
  let release: (() => void) | undefined;

  const show = (ctx: ExtensionContext) =>
    ctx.ui.setStatus(
      "discuss",
      store.get() === undefined ? undefined : "◆ discussing · changes refused",
    );

  /** Shows the model the allowed tools only: pi's own, and ours it had. */
  const narrow = () => {
    const discussion = store.get();
    if (discussion === undefined) return;
    const active = pi.getActiveTools();
    for (const name of active) if (!known.has(name)) late.add(name);
    const had = new Set([...discussion.tools, ...late]);
    const next = pi
      .getAllTools()
      .filter(
        (tool) =>
          policyLists(discussPolicy, tool) &&
          (discussPolicy.get(tool.name)?.tool === "builtin" ||
            had.has(tool.name)),
      )
      .map((tool) => tool.name);
    if (
      active.length !== next.length ||
      next.some((name) => !active.includes(name))
    )
      pi.setActiveTools(next);
  };

  /**
   * Pi restores the tools the transcript last declared, and declares a change
   * only with the next request. Outside the mode, where the conversation's
   * last declaration was made inside it, those are the hidden-down ones: puts
   * back the tools the state beside it names, and keeps what pi activated as
   * new.
   */
  const widen = (ctx: ExtensionContext) => {
    let state: DiscussState | undefined;
    let narrowed = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      state = stateOf(entry) ?? state;
      if (
        entry.type === "message" &&
        entry.message.role === "system" &&
        (entry.message.toolsAdded?.length || entry.message.toolsRemoved?.length)
      )
        narrowed = state?.on === true;
    }
    if (!narrowed || state === undefined) return;
    const listed = pi
      .getAllTools()
      .filter((tool) => policyLists(discussPolicy, tool))
      .map((tool) => tool.name);
    const fresh = pi.getActiveTools().filter((name) => !listed.includes(name));
    pi.setActiveTools([...new Set([...state.tools, ...fresh])]);
  };

  const take = (discussion: Discussion | undefined) => {
    changes.held = discussion !== undefined;
    again = discussion !== undefined;
    known = new Set(pi.getAllTools().map((tool) => tool.name));
    late.clear();
    store.set(discussion);
  };

  /** The state of the session this one was forked from. */
  const forkedFrom = (file: string): DiscussState | undefined => {
    try {
      return lastState(parseSessionEntries(fs.readFileSync(file, "utf8")));
    } catch {
      // It cannot be told, so nothing is allowed until the user says so.
      return { on: true, tools: pi.getActiveTools() };
    }
  };

  const save = (state: DiscussState) => pi.appendEntry(DISCUSS_STATE, state);

  /** Whether a command stands in the way of entering, and says which. */
  const commandRuns = (ctx: ExtensionContext) => {
    if (changes.running.length === 0) return false;
    ctx.ui.notify(
      `Not discussing yet: ${changes.running.join(", ")} is still running. Wait for it to finish or cancel it, then run /discuss again.`,
      "warning",
    );
    return true;
  };

  const enter = async (ctx: ExtensionCommandContext) => {
    if (changes.held) {
      ctx.ui.notify(
        store.get() === undefined
          ? "Discuss mode starts once the turn in progress has stopped."
          : "Already discussing. /discuss off ends it.",
        "info",
      );
      return;
    }
    if (commandRuns(ctx)) return;
    // From here no change starts.
    changes.held = true;
    const busy = !ctx.isIdle();
    if (busy || changes.calls.size > 0) {
      ctx.ui.notify("Stopping the work in progress…", "info");
      if (busy) ctx.abort();
      let left = false;
      const released = new Promise<void>((resolve) => {
        release = () => {
          left = true;
          resolve();
        };
      });
      const settled = async () => {
        await ctx.waitForIdle();
        while (changes.calls.size > 0)
          await Promise.allSettled(changes.calls.keys());
      };
      try {
        await Promise.race([settled(), released]);
      } catch (error) {
        if (!left) {
          release = undefined;
          changes.held = false;
        }
        throw error;
      }
      // `/discuss off` was run meanwhile, or that and `/discuss` again.
      if (left) return;
      release = undefined;
      // A worktree switch, which is never held, may have started meanwhile.
      if (commandRuns(ctx)) {
        changes.held = false;
        return;
      }
    }
    const discussion = { tools: pi.getActiveTools() };
    take(discussion);
    again = false;
    show(ctx);
    save({ on: true, ...discussion });
    narrow();
    ctx.ui.notify(
      `Discussing: nothing is changed until /discuss off.${busy ? " The turn in progress was stopped." : ""} /obj draft writes an idea up for your approval.`,
      "info",
    );
  };

  const leave = (ctx: ExtensionCommandContext) => {
    const discussion = store.get();
    if (discussion === undefined) {
      changes.held = false;
      if (release !== undefined) {
        release();
        release = undefined;
        // A client may answer nothing until `/discuss` has returned, and the
        // call that asked outlived the turn it was made in.
        if (ctx.mode === "rpc")
          withdrawQuestions(new Set(changes.calls.values()));
      }
      ctx.ui.notify("Not discussing. /discuss starts it.", "info");
      return;
    }
    for (const name of pi.getActiveTools())
      if (!known.has(name)) late.add(name);
    changes.held = false;
    store.set(undefined);
    again = false;
    show(ctx);
    const tools = [...new Set([...discussion.tools, ...late])];
    save({ on: false, tools });
    pi.setActiveTools(tools);
    // A run in progress is told now; the next one is told when it starts.
    if (!ctx.isIdle() && heard(ctx)) pi.sendMessage(message(false));
    ctx.ui.notify("Discuss mode is over; changes are allowed again.", "info");
  };

  const command = defineCommand<ExtensionCommandContext>({
    name: "discuss",
    description: "Talk ideas through with every change refused: /discuss [off]",
    help: (text, ctx, error) => {
      ctx.ui.notify(text, error === undefined ? "info" : "error");
    },
    bare: {
      description:
        "turn discuss mode on: the model can read, and change nothing",
      run: enter,
    },
    verbs: {
      off: noArgs({
        usage: "",
        description: "turn it off, with the tools as they were",
        changes: false,
        run: (_rest, ctx) => leave(ctx),
      }),
    },
  });
  pi.registerCommand(command.name, {
    description: command.description,
    handler: command.handler,
    getArgumentCompletions: command.getArgumentCompletions,
  });
  registerSlashAlias(pi, {
    name: "discuss",
    description: "Discuss mode: :discuss [off]",
    verbs: { names: command.verbs },
  });
  setStatusColor("discuss", () => "warning");

  pi.on("session_start", (event, ctx) => {
    const own = lastState(ctx.sessionManager.getEntries());
    const state =
      event.reason === "fork" && event.previousSessionFile !== undefined
        ? forkedFrom(event.previousSessionFile)
        : own;
    const on = state?.on === true;
    take(on ? { tools: state.tools } : undefined);
    show(ctx);
    if (on) narrow();
    else widen(ctx);
    if (on !== (own?.on === true))
      save({ on, tools: on ? state.tools : pi.getActiveTools() });
  });
  // A fork reads the mode from this session's file. Without one the new
  // session could start with changes allowed.
  pi.on("session_before_fork", (_event, ctx) => {
    if (store.get() === undefined) return;
    const file = ctx.sessionManager.getSessionFile();
    if (file !== undefined && fs.existsSync(file)) return;
    ctx.ui.notify(
      "This session is not saved, so a fork would lose discuss mode. /discuss off first.",
      "warning",
    );
    return { cancel: true };
  });
  pi.on("tool_call", (event) => {
    if (!changes.held) return;
    const tool = pi.getAllTools().find((t) => t.name === event.toolName);
    if (policyAllows(discussPolicy, tool, event.input)) return;
    const reading = tool !== undefined && policyLists(discussPolicy, tool);
    return {
      block: true,
      reason: `Discuss mode is on: ${event.toolName} ${reading ? "may only read" : "is refused"}. Talk it through with the user and change nothing; only they can end it, with /discuss off.`,
    };
  });
  pi.on("user_bash", () => {
    if (!changes.held) return;
    return {
      result: {
        output:
          "Not run: shell commands are refused in discuss mode. /discuss off ends it.",
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    };
  });
  pi.on("before_agent_start", (_event, ctx) => {
    narrow();
    const on = store.get() !== undefined;
    if (on ? !again && heard(ctx) : !heard(ctx)) return;
    again = false;
    return { message: message(on) };
  });
  // A run that compacts goes on without `before_agent_start`.
  pi.on("session_compact", (_event, ctx) => {
    if (store.get() === undefined || heard(ctx)) return;
    again = false;
    pi.sendMessage(message(true));
  });
  // Going to another point of the session brings back the tools of that point.
  pi.on("session_tree", (_event, ctx) => {
    const discussion = store.get();
    if (discussion === undefined) {
      widen(ctx);
      return;
    }
    narrow();
    // So that this branch says, too, what its narrowed tools stand for.
    if (lastState(ctx.sessionManager.getBranch())?.on !== true)
      save({ on: true, ...discussion });
  });
}
