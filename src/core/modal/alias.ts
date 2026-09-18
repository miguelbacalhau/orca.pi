import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCommand } from "./registry.ts";

/** What a `:` alias of a slash command needs to know. */
export interface SlashAlias {
  /** The `:` name, without the colon. */
  name: string;
  /** The `/` command it dispatches to, without the slash; defaults to `name`. */
  target?: string;
  description: string;
}

type Dispatch = (line: string) => void;

/**
 * The anchor for one alias's dispatcher. It lives on `globalThis`, keyed
 * under a well-known symbol, so the dispatcher installed by the newest
 * evaluation of the extension is the one the command reads, whichever
 * evaluation registered the command.
 */
function anchorKey(name: string): symbol {
  return Symbol.for(`orca.pi/alias/${name}`);
}

function dispatch(name: string, line: string): void {
  const holder = globalThis as Record<symbol, Dispatch | undefined>;
  const send = holder[anchorKey(name)];
  if (send === undefined) {
    throw new Error(`alias ":${name}" has no dispatcher`);
  }
  send(line);
}

/**
 * Registers `:<name>` as an alias of `/<target>`: `:name args` sends the line
 * `/target args` into the current session as a user message, and a bare
 * `:name` sends `/target`.
 *
 * The modal registry outlives this module's evaluation — it is anchored on
 * `globalThis`, and a worktree switch re-imports the whole extension — so a
 * `:` command registered by an earlier evaluation survives with a stale `pi`
 * in its closure. The registered `execute` therefore closes over nothing:
 * it reads the dispatcher from the alias's anchor at call time, and every
 * call of this function installs the live `pi.sendUserMessage` there first.
 * The duplicate-name rejection a re-registration raises is tolerated on
 * purpose, because the earlier definition dispatches through the same
 * anchor. Running an alias whose anchor is empty throws, loudly, since a
 * silent no-op would look like a command that did nothing.
 */
export function registerSlashAlias(pi: ExtensionAPI, alias: SlashAlias): void {
  const { name, description } = alias;
  const target = alias.target ?? name;
  const holder = globalThis as Record<symbol, Dispatch | undefined>;
  holder[anchorKey(name)] = (line) => {
    pi.sendUserMessage(line, { expandPromptTemplates: true });
  };
  try {
    registerCommand({
      name,
      description,
      execute: (args) => {
        const rest = args.trim();
        dispatch(name, rest === "" ? `/${target}` : `/${target} ${rest}`);
      },
    });
  } catch {
    // Already registered by an earlier evaluation of the extension in this
    // process; that definition reads the dispatcher installed just above.
  }
}
