import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

/** A line a command said, in a notice or to the user alone. */
export interface Said {
  text: string;
  level: string;
}

/** A command's `pi` and context that keep what it says, for the tool that runs it. */
export interface Hearing {
  pi: ExtensionAPI;
  ctx: ExtensionCommandContext;
  /** What the command said so far, in order. */
  said: Said[];
}

/**
 * `pi` and `ctx` for a tool that runs a command's own code: all that the
 * command says goes where it went, the notices into the chat and the rest to
 * the user, and is kept in `said` too, which is what the tool answers the
 * model with. A tool's context is no command's: it cannot wait for idle or
 * replace the session, so a tool runs no verb that does (a switch, the
 * removal of the worktree the session is in).
 */
export function hearing(pi: ExtensionAPI, ctx: ExtensionContext): Hearing {
  const said: Said[] = [];
  const ui = instead(ctx.ui, {
    notify: (text: string, level = "info") => {
      said.push({ text, level });
      ctx.ui.notify(text, level as never);
    },
  });
  return {
    said,
    pi: instead(pi, {
      appendEntry: (type: string, data?: unknown) => {
        const { text, level } = (data ?? {}) as Partial<Said>;
        if (typeof text === "string")
          said.push({ text, level: level ?? "info" });
        pi.appendEntry(type, data);
      },
    }),
    ctx: instead(ctx, {
      ui,
      // A tool's turn runs: waiting for its end would never return.
      waitForIdle: () => {
        throw new Error(MOVES);
      },
      switchSession: () => {
        throw new Error(MOVES);
      },
    }) as ExtensionCommandContext,
  };
}

/** Why a tool ran no further: the verb would replace the session, which cannot be done while it runs. */
const MOVES =
  "Not done: this moves the session to another worktree, which cannot be done from here";

/**
 * `of` with `own` in the place of some of its members. Everything else is
 * read from `of` itself and called on it, since Pi's objects may keep what
 * they go by where only they reach it.
 */
function instead<T extends object>(of: T, own: Record<string, unknown>): T {
  return new Proxy(of, {
    get(target, key) {
      if (typeof key === "string" && Object.hasOwn(own, key)) return own[key];
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** What a tool answers the model with after a command ran: the lines it said. */
export const heardText = (said: readonly Said[]): string =>
  said.map((one) => one.text).join("\n\n") || "Nothing to say.";
