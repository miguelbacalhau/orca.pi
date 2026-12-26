import type { AutocompleteItem } from "@earendil-works/pi-tui";

/**
 * One verb of a slash command: `/name <verb> …`. The library splits the verb
 * off and hands the verb the remaining words; whatever grammar those words
 * follow — flags, `from <ref>`, a free-text description — is the verb's own
 * business, inside `run`.
 */
export interface Verb<Ctx> {
  /**
   * The argument syntax after the verb, for the usage line: `<description>`,
   * `[--all]`, `<name> [into <name>]`. Empty for a verb without arguments.
   */
  usage: string;
  /** One line: what the verb does. Shown in the usage and next to the verb in completion. */
  description: string;
  /**
   * Runs the verb. `rest` is every word after the verb, empty when there is
   * none; `raw` is the text after the verb as it was typed, whitespace
   * and all, for a verb whose argument is prose. Throw a `UsageError` to
   * have the usage printed under its message; any other rejection surfaces
   * to the caller untouched.
   */
  run(rest: string[], ctx: Ctx, raw: string): void | Promise<void>;
  /**
   * Optional completion for the verb's arguments. `done` is every completed
   * word after the verb; `word` is the partial word under the cursor, empty
   * right after a space. Returns candidates for `word` alone: the library
   * rebuilds the full argument string (see `defineCommand`), so a candidate
   * never contains the verb or the words before it.
   */
  complete?(
    done: string[],
    word: string,
  ): AutocompleteItem[] | Promise<AutocompleteItem[]>;
}

/** What bare invocation, `/name` with no verb, does. */
export interface Bare<Ctx> {
  /** One line, for the `/name` usage row. */
  description: string;
  run(ctx: Ctx): void | Promise<void>;
}

export interface CommandSpec<Ctx> {
  /** The slash command's name, without the slash. */
  name: string;
  /** One line for pi's command list. */
  description: string;
  /** The verbs, in the order the usage lists them. `help` is reserved. */
  verbs: Record<string, Verb<Ctx>>;
  /**
   * Prints help. `text` is the usage, or, when the invocation was wrong,
   * `error` with only what it needs: the failing verb's usage row under a
   * `UsageError` that verb threw, the verb list beside an unknown verb.
   */
  help(text: string, ctx: Ctx, error?: string): void;
  /**
   * What bare invocation does. Without it, bare `/name` prints the usage;
   * with it, `/name help` is the way to the usage and the bare row of the
   * usage carries this description.
   */
  bare?: Bare<Ctx>;
  /**
   * Extra usage rows for forms the verb table does not own — a prefix the
   * caller peels off before dispatch, such as `/git pr #123 <verb>`. Each is
   * the syntax after `/name` and its description, listed after the verbs
   * and aligned with them.
   */
  notes?: Array<[syntax: string, description: string]>;
}

/** A slash command as `defineCommand` builds it: what `pi.registerCommand` takes, plus the usage. */
export interface DefinedCommand<Ctx> {
  name: string;
  description: string;
  /** The generated usage: one row per verb, then the bare and help rows. */
  usage: string;
  /**
   * The words `handler` dispatches as a verb, exact: the spec's verbs in
   * declaration order, then `help`. What a command-line alias hands the renderer.
   */
  verbs: readonly string[];
  handler(args: string, ctx: Ctx): Promise<void>;
  getArgumentCompletions(prefix: string): Promise<AutocompleteItem[]>;
}

/**
 * Thrown by a verb's `run` to reject its arguments: the library prints the
 * message, prefixed with the verb's name, above that verb's usage row,
 * through the spec's `help`. Anything else a verb throws is not a usage problem and is
 * left to the caller.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Splits an argument string into words; whitespace-only input gives none. */
export function words(args: string): string[] {
  return args.split(/\s+/).filter((word) => word !== "");
}

/**
 * The verb, with `run` refusing any argument: `/name verb extra` prints
 * `verb: takes no arguments` above the verb's usage instead of running.
 */
export function noArgs<Ctx>(verb: Verb<Ctx>): Verb<Ctx> {
  return {
    ...verb,
    run(rest, ctx) {
      if (rest.length > 0) throw new UsageError("takes no arguments");
      return verb.run([], ctx, "");
    },
  };
}

const HELP = "help";

/** Rows aligned on the description column: `syntax  description`. */
function table(rows: Array<[syntax: string, description: string]>): string {
  const width = Math.max(0, ...rows.map(([syntax]) => syntax.length));
  return rows
    .map(([syntax, description]) => `${syntax.padEnd(width)}  ${description}`)
    .join("\n");
}

/**
 * Builds a slash command out of verbs. The result is what `pi.registerCommand`
 * takes — a `handler` and a `getArgumentCompletions` — plus the generated
 * `usage`, so one call gives a command its dispatch, its help, and its
 * argument completion.
 *
 * Dispatch: the first word is the verb, the rest go to that verb's `run`.
 * `help` is built in and prints the usage; a spec that declares a `help` verb
 * of its own is a programming error and throws here. An unknown verb prints
 * one line, `Unknown verb "x". Verbs: a, b, help`; a `UsageError` prints its
 * message above the failing verb's usage row alone. Bare invocation runs
 * `bare` when the spec has one and prints the usage otherwise.
 *
 * Completion follows pi's replacement contract. Pi hands
 * `getArgumentCompletions` everything after the command name and, when a
 * suggestion is applied, deletes exactly that text and inserts the item's
 * `value` — so a value is the whole argument string, not the word under the
 * cursor. Without a space in the prefix the candidates are the verbs, `help`
 * included, filtered by prefix. With one, the verb's `complete` is asked for
 * candidates for the partial last word, and each candidate's `value` is
 * rebuilt as `verb done… candidate` while its `label` stays the short name
 * the menu shows. A verb without `complete` offers nothing.
 */
export function defineCommand<Ctx>(
  spec: CommandSpec<Ctx>,
): DefinedCommand<Ctx> {
  const { name, verbs, bare, notes = [] } = spec;
  if (Object.hasOwn(verbs, HELP)) {
    throw new Error(
      `command "/${name}" declares a "${HELP}" verb, which is built in`,
    );
  }
  const verb = (word: string): Verb<Ctx> | undefined =>
    Object.hasOwn(verbs, word) ? verbs[word] : undefined;
  const verbNames: readonly string[] = [...Object.keys(verbs), HELP];

  const syntax = (key: string, def: Verb<Ctx>) =>
    `/${name} ${key}${def.usage === "" ? "" : ` ${def.usage}`}`;
  const rows: Array<[string, string]> = Object.entries(verbs).map(
    ([key, def]) => [syntax(key, def), def.description],
  );
  for (const [syntax, description] of notes) {
    rows.push([`/${name} ${syntax}`, description]);
  }
  if (bare === undefined) {
    rows.push([`/${name}`, "this help"]);
  } else {
    rows.push(
      [`/${name}`, bare.description],
      [`/${name} ${HELP}`, "this help"],
    );
  }
  const usage = table(rows);

  const showHelp = (ctx: Ctx): void => spec.help(usage, ctx);

  const handler = async (args: string, ctx: Ctx): Promise<void> => {
    const [first, ...rest] = words(args);
    if (first === undefined) {
      if (bare === undefined) showHelp(ctx);
      else await bare.run(ctx);
      return;
    }
    if (first === HELP) {
      showHelp(ctx);
      return;
    }
    const def = verb(first);
    if (def === undefined) {
      const error = `Unknown verb "${first}". Verbs: ${verbNames.join(", ")}`;
      spec.help(error, ctx, error);
      return;
    }
    try {
      await def.run(rest, ctx, args.replace(/^\s*\S+/, ""));
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      const message = `${first}: ${error.message}`;
      spec.help(
        `${message}\n${table([[syntax(first, def), def.description]])}`,
        ctx,
        message,
      );
    }
  };

  const verbItems = (partial: string): AutocompleteItem[] =>
    [
      ...Object.entries(verbs).map(([key, def]) => [key, def.description]),
      [HELP, "this help"],
    ]
      .filter(([key]) => key.startsWith(partial))
      .map(([key, description]) => ({ value: key, label: key, description }));

  const getArgumentCompletions = async (
    prefix: string,
  ): Promise<AutocompleteItem[]> => {
    const text = prefix.trimStart();
    const space = text.indexOf(" ");
    if (space === -1) return verbItems(text);
    const first = text.slice(0, space);
    const def = verb(first);
    if (def?.complete === undefined) return [];
    const argText = text.slice(space + 1);
    const lastSpace = argText.lastIndexOf(" ");
    const done = words(argText.slice(0, lastSpace + 1));
    const word = argText.slice(lastSpace + 1);
    const items = await def.complete(done, word);
    return items.map((item) => ({
      ...item,
      value: [first, ...done, item.value].join(" "),
    }));
  };

  return {
    name,
    description: spec.description,
    usage,
    verbs: verbNames,
    handler,
    getArgumentCompletions,
  };
}

/** A command of a group: `/group <name> …`, which takes the words after its name. */
export type GroupMember<Ctx> = Pick<
  DefinedCommand<Ctx>,
  "description" | "usage" | "verbs" | "handler" | "getArgumentCompletions"
>;

export interface GroupSpec<Ctx> {
  /** The slash command's name, without the slash. */
  name: string;
  /** One line for pi's command list. */
  description: string;
  /**
   * The commands under it, in the order the usage lists them, each by the
   * word that follows the group's name. One made by `defineCommand` is named
   * with the group's name before its own (`git worktree`), so that its usage
   * and its errors spell the line as it is typed. `help` is reserved.
   */
  commands: Record<string, GroupMember<Ctx>>;
  /** Prints help, as a `CommandSpec`'s does. */
  help(text: string, ctx: Ctx, error?: string): void;
  /** What bare invocation does; without it, bare `/name` prints the usage. */
  bare?: Bare<Ctx>;
}

/** A group as `defineGroup` builds it: a command, and the verbs of each command under it. */
export interface DefinedGroup<Ctx> extends DefinedCommand<Ctx> {
  /** By member: the words it dispatches as verbs, for a renderer that highlights two levels. */
  under: Readonly<Record<string, readonly string[]>>;
}

/**
 * Builds a slash command whose first word names another command and whose
 * second is that one's verb: `/git worktree switch main`. Dispatch,
 * help and completion are `defineCommand`'s, one level up: the first word
 * picks the member, which gets the rest as its own arguments, whitespace and
 * all; `help` prints every member's usage, then the bare and help rows; an
 * unknown word gets the one line that lists the members. Completion offers
 * the members until a space follows one, then that member's candidates, each
 * `value` with the member's name put back before it, since pi replaces the
 * whole argument string.
 */
export function defineGroup<Ctx>(spec: GroupSpec<Ctx>): DefinedGroup<Ctx> {
  const { name, commands, bare } = spec;
  if (Object.hasOwn(commands, HELP)) {
    throw new Error(
      `command "/${name}" declares a "${HELP}" command, which is built in`,
    );
  }
  const member = (word: string): GroupMember<Ctx> | undefined =>
    Object.hasOwn(commands, word) ? commands[word] : undefined;
  const names: readonly string[] = [...Object.keys(commands), HELP];
  const usage = [
    ...Object.values(commands).map((one) => one.usage),
    table(
      bare === undefined
        ? [[`/${name}`, "this help"]]
        : [
            [`/${name}`, bare.description],
            [`/${name} ${HELP}`, "this help"],
          ],
    ),
  ].join("\n");

  const handler = async (args: string, ctx: Ctx): Promise<void> => {
    const [first] = words(args);
    if (first === undefined) {
      if (bare === undefined) spec.help(usage, ctx);
      else await bare.run(ctx);
      return;
    }
    if (first === HELP) {
      spec.help(usage, ctx);
      return;
    }
    const one = member(first);
    if (one === undefined) {
      const error = `Unknown command "${first}". /${name} has: ${names.join(", ")}`;
      spec.help(error, ctx, error);
      return;
    }
    // Its own arguments as they were typed, without the space that ends its name.
    await one.handler(args.replace(/^\s*\S+\s?/, ""), ctx);
  };

  const getArgumentCompletions = async (
    prefix: string,
  ): Promise<AutocompleteItem[]> => {
    const text = prefix.trimStart();
    const space = text.indexOf(" ");
    if (space === -1)
      return [
        ...Object.entries(commands).map(([key, one]) => [key, one.description]),
        [HELP, "this help"],
      ]
        .filter(([key]) => key.startsWith(text))
        .map(([key, description]) => ({ value: key, label: key, description }));
    const first = text.slice(0, space);
    const one = member(first);
    if (one === undefined) return [];
    const items = await one.getArgumentCompletions(text.slice(space + 1));
    return items.map((item) => ({ ...item, value: `${first} ${item.value}` }));
  };

  return {
    name,
    description: spec.description,
    usage,
    verbs: names,
    under: Object.fromEntries(
      Object.entries(commands).map(([key, one]) => [key, one.verbs]),
    ),
    handler,
    getArgumentCompletions,
  };
}
