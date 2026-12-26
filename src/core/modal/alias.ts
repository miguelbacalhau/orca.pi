import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { commandByName, registerCommand } from "./registry.ts";
import { openMode, type Target } from "./room.ts";
import type { CommandDefinition, VerbTable } from "./types.ts";

/** Marks a command that `registerSlashAlias` made, over every load of the extension. */
const ALIAS = Symbol.for("orca.pi/modal-alias-made");
type Made = CommandDefinition & { [ALIAS]?: true };

/** What a command-line alias of a slash command needs to know. */
export interface SlashAlias {
  /** The name on the command line, without the slash. */
  name: string;
  /** The `/` command it dispatches to, without the slash; defaults to `name`. */
  target?: string;
  description: string;
  /** The verbs the cmd-line renderer highlights after `/name`; omit for none. */
  verbs?: VerbTable;
  /**
   * Does in the hub what the command does, called with its arguments while the
   * key that gave it is known (`whenGiven`), in place of a line sent to Pi. It
   * reports its own failures. `question` is what the hub's chat showed the
   * user as they gave it.
   */
  run?(args: string, question?: string): void;
}

type Dispatch = (line: string, target: Target) => void;

/**
 * What sits at an alias's anchor: the dispatcher itself, still a plain
 * callable so an `execute` from any build can call it directly, carrying the
 * alias's verb table as a property. An anchor installed by an earlier build
 * is a bare function and simply has no `verbs`.
 */
type AliasAnchor = Dispatch & { verbs?: VerbTable };

/**
 * The anchor key for one alias's dispatcher. It lives on `globalThis`, keyed
 * under a well-known symbol, so the dispatcher installed by the newest
 * evaluation of the extension is the one the command reads, whichever
 * evaluation registered the command.
 */
function anchorKey(name: string): symbol {
  return Symbol.for(`orca.pi/alias/${name}`);
}

/** The anchor for `name`, or undefined when no evaluation has installed one. */
function anchor(name: string): AliasAnchor | undefined {
  const holder = globalThis as Record<symbol, AliasAnchor | undefined>;
  return holder[anchorKey(name)];
}

/**
 * Gives `line`, a line of the command that `:<name>` stands for, to the
 * conversation `target` as the alias does: for a key that acts by a command.
 */
export function dispatch(name: string, line: string, target: Target): void {
  const send = anchor(name);
  if (send === undefined) {
    throw new Error(`alias "/${name}" has no dispatcher`);
  }
  send(line, target);
}

/** The verb table the newest registration of `name` installed, if any. */
function verbsOf(name: string): VerbTable | undefined {
  return anchor(name)?.verbs;
}

/**
 * Registers `/<name>` on the command line as an alias of `/<target>`: `/name args` sends the line
 * `/target args` into the conversation the input talks to as a user message,
 * and a bare `/name` sends `/target`. Which conversation that is comes with
 * the line: this module may be another extension's copy, which knows no room.
 * In the hub an alias with a `run` calls that instead.
 *
 * The modal registry outlives this module's evaluation — it is anchored on
 * `globalThis`, and a worktree switch re-imports the whole extension — so a
 * command-line command registered by an earlier evaluation survives with a stale `pi`
 * in its closure. The registered `execute` therefore closes over nothing:
 * it reads the dispatcher from the alias's anchor at call time, and every
 * call of this function installs the live `pi.sendUserMessage` there first.
 * The verb table rides on the same anchor as a property, so the registered
 * `verbs()` likewise closes over nothing and an earlier evaluation's
 * definition reads the live table.
 * The duplicate-name rejection a re-registration raises is tolerated on
 * purpose, because the earlier definition dispatches through the same
 * anchor. Running an alias whose anchor is empty throws, loudly, since a
 * silent no-op would look like a command that did nothing.
 */
export function registerSlashAlias(pi: ExtensionAPI, alias: SlashAlias): void {
  const { name, description } = alias;
  const target = alias.target ?? name;
  const holder = globalThis as Record<symbol, AliasAnchor | undefined>;
  const send: AliasAnchor = (line, to) => {
    // A definition of an older build knows no conversation, and none is guessed.
    if (!to) throw new Error(`/${name} is of an older Orca: restart Pi`);
    void to.deliver(line, "prompt", (line, question) => {
      if (alias.run) alias.run(line.slice(target.length + 1).trim(), question);
      else pi.sendUserMessage(line, { expandPromptTemplates: true });
    });
  };
  send.verbs = alias.verbs;
  holder[anchorKey(name)] = send;
  try {
    const made: Made = {
      name,
      description,
      inRoom: true,
      execute: (args, _ctx, to) => {
        const rest = args.trim();
        dispatch(name, rest === "" ? `/${target}` : `/${target} ${rest}`, to);
      },
      verbs: () => verbsOf(name),
      [ALIAS]: true,
    };
    registerCommand(made);
  } catch {
    // Already registered by an earlier evaluation of the extension in this
    // process; that definition reads the dispatcher and the verb table
    // installed just above. What it says of itself is this load's: only
    // of one that an alias made, not of another extension's of that name.
    const kept = commandByName(name) as Made | undefined;
    if (kept?.[ALIAS]) kept.description = description;
  }
}

/** The usage of a view's command, which has no verb: also what it says of an argument. */
export const viewUsage = (name: string): string =>
  `/${name} takes no arguments: typed alone, it opens the ${name} view`;

/** A view that a command opens: a mode that fills the screen. */
export interface ViewCommand {
  /** The command's name, without the slash, and the name on the command line. */
  name: string;
  /** The mode it opens; the command's name by default. */
  mode?: string;
  /** One line for the command lists. */
  description: string;
}

/**
 * Registers `/<name>`, which opens a view when the user types it, as the
 * mode's key does: with Pi and on the command line. It takes no argument,
 * and says in a line when it opens nothing: without a terminal, or over
 * what `openMode` refuses to cover. In a room the line goes to the room,
 * as every alias's does, which opens the view by itself.
 */
export function registerViewCommand(pi: ExtensionAPI, view: ViewCommand): void {
  const { name, description } = view;
  pi.registerCommand(name, {
    description,
    handler: async (args, ctx) => {
      const rest = args.trim();
      if (rest !== "") {
        // Its whole usage is that line, which `help` says too.
        ctx.ui.notify(viewUsage(name), rest === "help" ? "info" : "error");
        return;
      }
      openView(ctx, name, view.mode);
    },
  });
  registerSlashAlias(pi, { name, description });
}

/**
 * Opens the view of `/<name>` for the user who typed it bare, and says in a
 * line when none opens: without a terminal, where it throws if there is
 * nobody to tell, or over what `openMode` refuses to cover.
 */
export function openView(
  ctx: ExtensionContext,
  name: string,
  mode = name,
): void {
  if (ctx.mode !== "tui") {
    const line = `/${name} opens the ${name} view, which needs a terminal`;
    if (!ctx.hasUI)
      throw new Error(
        `${line} (requires TUI mode, but the current mode is "${ctx.mode}")`,
      );
    ctx.ui.notify(line, "info");
    return;
  }
  if (!openMode(mode))
    ctx.ui.notify(
      `The ${name} view cannot open over what is on screen now`,
      "warning",
    );
}
