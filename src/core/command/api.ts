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
   * Whether the verb changes something, for these arguments when it depends
   * on them. One that does is run through the spec's `guard`.
   */
  changes: boolean | ((rest: readonly string[]) => boolean);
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

/**
 * What bare invocation, `/name` with no verb, does. It shows or picks: it is
 * never put to `guard`, so what changes something is a verb.
 */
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
   * Runs a verb that changes something, given the command as it is typed
   * (`/name verb`), or does not: a returned reason, printed as an error,
   * says why. Without it such a verb runs as any other.
   */
  guard?(what: string, run: () => Promise<void>): Promise<string | undefined>;
  /**
   * What bare invocation does. Without it, bare `/name` prints the usage;
   * with it, `/name help` is the way to the usage and the bare row of the
   * usage carries this description.
   */
  bare?: Bare<Ctx>;
  /**
   * Extra usage rows for forms the verb table does not own — a prefix the
   * caller peels off before dispatch, such as `/pr #123 <verb>`. Each is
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
   * declaration order, then `help`. What a `:` alias hands the renderer.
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
    const changes =
      typeof def.changes === "function" ? def.changes(rest) : def.changes;
    const run = async () => {
      await def.run(rest, ctx, args.replace(/^\s*\S+/, ""));
    };
    try {
      if (changes && spec.guard !== undefined) {
        const refusal = await spec.guard(`/${name} ${first}`, run);
        if (refusal !== undefined) spec.help(refusal, ctx, refusal);
      } else await run();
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
