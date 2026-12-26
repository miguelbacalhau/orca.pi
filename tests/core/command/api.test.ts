import {
  type AutocompleteItem,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
  type CommandSpec,
  defineCommand,
  defineGroup,
  noArgs,
  UsageError,
  type Verb,
  words,
} from "../../../src/core/command/api.ts";

/** The context the specs under test are handed: a notifier to read back. */
interface Ctx {
  said: Array<[string, string | undefined]>;
}

const ctx = (): Ctx => ({ said: [] });

const help: CommandSpec<Ctx>["help"] = (text, c, error) => {
  c.said.push([text, error]);
};

const names = ["main", "feature", "topic-a"];
const nameItems = (word: string): AutocompleteItem[] =>
  names
    .filter((name) => name.startsWith(word))
    .map((name) => ({ value: name, label: name, description: "worktree" }));

/** A spec shaped like `/git worktree`: a picker on bare invocation and verbs with completion. */
function worktreeLike(runs: string[] = []): CommandSpec<Ctx> {
  const record =
    (verb: string): Verb<Ctx>["run"] =>
    (rest) => {
      runs.push([verb, ...rest].join(" "));
    };
  return {
    name: "x",
    description: "A worktree-shaped command",
    verbs: {
      switch: {
        usage: "<name>",
        description: "switch to a worktree",
        run: record("switch"),
        complete: (done, word) => (done.length === 0 ? nameItems(word) : []),
      },
      merge: {
        usage: "<name> [into <name>]",
        description: "merge a worktree's branch",
        run: record("merge"),
        complete: (done, word) => {
          if (done.length === 0) return nameItems(word);
          if (done.length === 1) {
            return "into".startsWith(word)
              ? [{ value: "into", label: "into" }]
              : [];
          }
          return done[1] === "into" && done.length === 2 ? nameItems(word) : [];
        },
      },
      plain: {
        usage: "",
        description: "a verb without completion",
        run: record("plain"),
      },
    },
    help,
    bare: {
      description: "pick a worktree to switch to",
      run: (c) => {
        c.said.push(["picked", undefined]);
      },
    },
  };
}

/** A spec shaped like `/git pr`: no bare handler, one verb refusing arguments. */
function prLike(runs: string[] = []): CommandSpec<Ctx> {
  return {
    name: "p",
    description: "A pr-shaped command",
    verbs: {
      show: noArgs({
        usage: "",
        description: "the pull request",
        run: () => {
          runs.push("show");
        },
      }),
      create: {
        usage: "[--ready]",
        description: "open one",
        run: (rest) => {
          if (rest.some((word) => word !== "--ready")) {
            throw new UsageError(`unknown option "${rest[0]}"`);
          }
          runs.push(`create ${rest.join(" ")}`.trim());
        },
      },
      slow: {
        usage: "",
        description: "rejects asynchronously",
        run: async () => {
          await Promise.resolve();
          throw new Error("boom");
        },
      },
    },
    help,
  };
}

/** The last thing `help` printed. */
const printed = (c: Ctx) => c.said.at(-1);

describe("defineCommand", () => {
  describe("usage", () => {
    it("gives the bare row its own description and adds a help row when there is a bare handler", () => {
      const { usage } = defineCommand(worktreeLike());
      expect(usage.split("\n")).toEqual([
        "/x switch <name>               switch to a worktree",
        "/x merge <name> [into <name>]  merge a worktree's branch",
        "/x plain                       a verb without completion",
        "/x                             pick a worktree to switch to",
        "/x help                        this help",
      ]);
    });

    it("lists the verbs in declaration order, then the notes aligned with them, then the help row", () => {
      const spec = prLike();
      spec.notes = [["#123 <verb>", "the same verbs against a number"]];
      const { usage } = defineCommand(spec);
      expect(usage.split("\n")).toEqual([
        "/p show              the pull request",
        "/p create [--ready]  open one",
        "/p slow              rejects asynchronously",
        "/p #123 <verb>       the same verbs against a number",
        "/p                   this help",
      ]);
    });
  });

  describe("verbs", () => {
    it("lists the spec's verbs in declaration order, then help", () => {
      expect(defineCommand(worktreeLike()).verbs).toEqual([
        "switch",
        "merge",
        "plain",
        "help",
      ]);
      expect(defineCommand(prLike()).verbs).toEqual([
        "show",
        "create",
        "slow",
        "help",
      ]);
    });
  });

  describe("dispatch", () => {
    it("prints the usage on bare invocation without a bare handler", async () => {
      const command = defineCommand(prLike());
      const c = ctx();
      await command.handler("", c);
      await command.handler("   ", c);
      expect(c.said).toEqual([
        [command.usage, undefined],
        [command.usage, undefined],
      ]);
    });

    it("runs the bare handler on bare invocation when there is one", async () => {
      const command = defineCommand(worktreeLike());
      const c = ctx();
      await command.handler("  ", c);
      expect(c.said).toEqual([["picked", undefined]]);
    });

    it("prints the usage for the built-in help verb either way", async () => {
      for (const spec of [prLike(), worktreeLike()]) {
        const command = defineCommand(spec);
        const c = ctx();
        await command.handler("help", c);
        expect(printed(c)).toEqual([command.usage, undefined]);
      }
    });

    it("rejects a spec that declares its own help verb", () => {
      const spec = prLike();
      spec.verbs.help = {
        usage: "",
        description: "mine",
        run: () => {},
      };
      expect(() => defineCommand(spec)).toThrow(
        /"help" verb, which is built in/,
      );
    });

    it("hands the verb the words after it", async () => {
      const runs: string[] = [];
      const command = defineCommand(worktreeLike(runs));
      const c = ctx();
      await command.handler("switch main", c);
      await command.handler("  merge   feature  into main ", c);
      await command.handler("plain", c);
      expect(runs).toEqual(["switch main", "merge feature into main", "plain"]);
      expect(c.said).toEqual([]);
    });

    it("hands the verb the text after it as it was typed, beside the words", async () => {
      const raws: string[] = [];
      const spec = worktreeLike();
      spec.verbs.plain.run = (_rest, _c, raw) => {
        raws.push(raw);
      };
      const command = defineCommand(spec);
      const c = ctx();
      await command.handler("plain", c);
      await command.handler("  plain  two  spaces\tand a tab\nand a line ", c);
      expect(raws).toEqual(["", "  two  spaces\tand a tab\nand a line "]);
    });

    it("names an unknown verb and the verbs on one line", async () => {
      const command = defineCommand(worktreeLike());
      const c = ctx();
      await command.handler("bogus now", c);
      const line = 'Unknown verb "bogus". Verbs: switch, merge, plain, help';
      expect(printed(c)).toEqual([line, line]);
    });

    it("does not treat prototype names as verbs", async () => {
      const command = defineCommand(worktreeLike());
      const c = ctx();
      await command.handler("constructor", c);
      expect(printed(c)?.[1]).toMatch(/^Unknown verb "constructor"\./);
    });

    it("prints a verb's usage error under its name", async () => {
      const runs: string[] = [];
      const command = defineCommand(prLike(runs));
      const c = ctx();
      await command.handler("create --ready", c);
      await command.handler("create --amend", c);
      expect(runs).toEqual(["create --ready"]);
      expect(printed(c)).toEqual([
        'create: unknown option "--amend"\n/p create [--ready]  open one',
        'create: unknown option "--amend"',
      ]);
    });

    it("refuses arguments to a noArgs verb", async () => {
      const runs: string[] = [];
      const command = defineCommand(prLike(runs));
      const c = ctx();
      await command.handler("show", c);
      await command.handler("show now", c);
      expect(runs).toEqual(["show"]);
      expect(printed(c)).toEqual([
        "show: takes no arguments\n/p show  the pull request",
        "show: takes no arguments",
      ]);
    });

    it("surfaces a verb's other rejections to the caller", async () => {
      const command = defineCommand(prLike());
      const c = ctx();
      await expect(command.handler("slow", c)).rejects.toThrow("boom");
      expect(c.said).toEqual([]);
    });
  });

  describe("completion", () => {
    it("offers the verbs, help included, filtered by prefix", async () => {
      const command = defineCommand(worktreeLike());
      expect(await command.getArgumentCompletions("")).toEqual([
        {
          value: "switch",
          label: "switch",
          description: "switch to a worktree",
        },
        {
          value: "merge",
          label: "merge",
          description: "merge a worktree's branch",
        },
        {
          value: "plain",
          label: "plain",
          description: "a verb without completion",
        },
        { value: "help", label: "help", description: "this help" },
      ]);
      expect(
        (await command.getArgumentCompletions("m")).map((item) => item.value),
      ).toEqual(["merge"]);
      expect(
        (await command.getArgumentCompletions("he")).map((item) => item.value),
      ).toEqual(["help"]);
      expect(await command.getArgumentCompletions("zz")).toEqual([]);
    });

    it("asks the verb for its argument and rebuilds the whole argument string", async () => {
      const command = defineCommand(worktreeLike());
      expect(await command.getArgumentCompletions("switch ma")).toEqual([
        { value: "switch main", label: "main", description: "worktree" },
      ]);
      expect(await command.getArgumentCompletions("switch ")).toEqual(
        names.map((name) => ({
          value: `switch ${name}`,
          label: name,
          description: "worktree",
        })),
      );
      expect(
        await command.getArgumentCompletions("merge feature into ma"),
      ).toEqual([
        {
          value: "merge feature into main",
          label: "main",
          description: "worktree",
        },
      ]);
      expect(await command.getArgumentCompletions("merge feature i")).toEqual([
        { value: "merge feature into", label: "into" },
      ]);
      // An asynchronous completer is awaited.
      const spec = worktreeLike();
      spec.verbs.switch.complete = async (_done, word) => nameItems(word);
      expect(
        await defineCommand(spec).getArgumentCompletions("switch to"),
      ).toEqual([
        { value: "switch topic-a", label: "topic-a", description: "worktree" },
      ]);
    });

    it("hands the verb the completed words and the partial one", async () => {
      const complete = vi.fn(() => []);
      const spec = worktreeLike();
      spec.verbs.merge.complete = complete;
      const command = defineCommand(spec);
      await command.getArgumentCompletions("merge");
      await command.getArgumentCompletions("merge ");
      await command.getArgumentCompletions("merge  feature   into  ma");
      expect(complete.mock.calls).toEqual([
        [[], ""],
        [["feature", "into"], "ma"],
      ]);
    });

    it("offers nothing for a verb without complete, an unknown verb, or help", async () => {
      const command = defineCommand(worktreeLike());
      expect(await command.getArgumentCompletions("plain ")).toEqual([]);
      expect(await command.getArgumentCompletions("bogus ma")).toEqual([]);
      expect(await command.getArgumentCompletions("help ")).toEqual([]);
    });

    /**
     * The contract pi's provider actually applies: it hands the command
     * everything after the first space, and `applyCompletion` deletes that
     * prefix and inserts the value. The whole line is what matters.
     */
    async function completed(line: string): Promise<string[]> {
      const command = defineCommand(worktreeLike());
      const slash: SlashCommand = {
        name: command.name,
        description: command.description,
        getArgumentCompletions: command.getArgumentCompletions,
      };
      const provider = new CombinedAutocompleteProvider([slash], process.cwd());
      const suggestions = await provider.getSuggestions(
        [line],
        0,
        line.length,
        {
          signal: new AbortController().signal,
        },
      );
      if (suggestions === null) return [];
      return suggestions.items.map(
        (item) =>
          provider.applyCompletion(
            [line],
            0,
            line.length,
            item,
            suggestions.prefix,
          ).lines[0] ?? "",
      );
    }

    it("completes the whole line through pi's own applyCompletion", async () => {
      expect(await completed("/x switch ma")).toEqual(["/x switch main"]);
      expect(await completed("/x merge feature into ma")).toEqual([
        "/x merge feature into main",
      ]);
      expect(await completed("/x sw")).toEqual(["/x switch"]);
      expect(await completed("/x plain zz")).toEqual([]);
    });
  });
});

describe("words", () => {
  it("splits on any whitespace and drops the empty words", () => {
    expect(words("")).toEqual([]);
    expect(words("  \n ")).toEqual([]);
    expect(words(" a  b\tc ")).toEqual(["a", "b", "c"]);
  });
});

describe("defineGroup", () => {
  function group(bare = false) {
    const ran: Array<[string, string]> = [];
    const help = (text: string, ctx: Ctx, error?: string) =>
      ctx.said.push([text, error]);
    const tree = defineCommand<Ctx>({
      name: "g tree",
      description: "Trees",
      help,
      bare: { description: "pick one", run: () => void ran.push(["tree", ""]) },
      verbs: {
        switch: {
          usage: "<name>",
          description: "go to one",
          run: (_rest, _ctx, raw) => void ran.push(["switch", raw]),
          complete: (_done, word) =>
            ["main", "topic"]
              .filter((name) => name.startsWith(word))
              .map((name) => ({ value: name, label: name })),
        },
      },
    });
    const defined = defineGroup<Ctx>({
      name: "g",
      description: "Everything of g",
      help,
      ...(bare
        ? {
            bare: {
              description: "open it",
              run: () => void ran.push(["bare", ""]),
            },
          }
        : {}),
      commands: {
        tree,
        save: {
          description: "save it",
          usage: "/g save [message]  save it",
          verbs: [],
          handler: async (args) => void ran.push(["save", args]),
          getArgumentCompletions: async () => [],
        },
      },
    });
    const ctx: Ctx = { said: [] };
    return { defined, ran, ctx };
  }

  it("hands the words after a member's name to that member, as they were typed", async () => {
    const { defined, ran, ctx } = group();
    await defined.handler("tree switch  main", ctx);
    await defined.handler("  tree", ctx);
    await defined.handler("save fix: the  thing ", ctx);
    expect(ran).toEqual([
      ["switch", "  main"],
      ["tree", ""],
      ["save", "fix: the  thing "],
    ]);
    expect(ctx.said).toEqual([]);
    // A member's own errors spell the whole line.
    await defined.handler("tree nope", ctx);
    expect(ctx.said).toEqual([
      [
        'Unknown verb "nope". Verbs: switch, help',
        'Unknown verb "nope". Verbs: switch, help',
      ],
    ]);
    await defined.handler("tree help", ctx);
    expect(ctx.said.at(-1)?.[0]).toContain("/g tree switch <name>  go to one");
  });

  it("prints every member's usage for help and when bare, and one line for a word it does not know", async () => {
    const { defined, ctx } = group();
    await defined.handler("", ctx);
    await defined.handler("help", ctx);
    const usage = [
      "/g tree switch <name>  go to one",
      "/g tree                pick one",
      "/g tree help           this help",
      "/g save [message]  save it",
      "/g  this help",
    ].join("\n");
    expect(defined.usage).toBe(usage);
    expect(ctx.said).toEqual([
      [usage, undefined],
      [usage, undefined],
    ]);
    await defined.handler("merge a", ctx);
    const error = 'Unknown command "merge". /g has: tree, save, help';
    expect(ctx.said.at(-1)).toEqual([error, error]);
  });

  it("runs what a bare line does where it has that, and keeps help for the usage", async () => {
    const { defined, ran, ctx } = group(true);
    await defined.handler(" ", ctx);
    expect(ran).toEqual([["bare", ""]]);
    expect(defined.usage.split("\n").slice(-2)).toEqual([
      "/g       open it",
      "/g help  this help",
    ]);
    await defined.handler("help", ctx);
    expect(ctx.said).toEqual([[defined.usage, undefined]]);
  });

  it("completes the members, then a member's own candidates with its name put back", async () => {
    const { defined } = group();
    const values = async (prefix: string) =>
      (await defined.getArgumentCompletions(prefix)).map((item) => item.value);
    expect(await values("")).toEqual(["tree", "save", "help"]);
    expect(await values("s")).toEqual(["save"]);
    expect(await values("tree ")).toEqual(["tree switch", "tree help"]);
    expect(await values("tree switch t")).toEqual(["tree switch topic"]);
    expect(await values("save ")).toEqual([]);
    expect(await values("nope ")).toEqual([]);
    expect(defined.verbs).toEqual(["tree", "save", "help"]);
    expect(defined.under).toEqual({ tree: ["switch", "help"], save: [] });
  });

  it("refuses a member called help", () => {
    expect(() =>
      defineGroup<Ctx>({
        name: "g",
        description: "",
        help: () => {},
        commands: { help: {} as never },
      }),
    ).toThrow('command "/g" declares a "help" command, which is built in');
  });
});
