import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { RowChoice } from "../../../src/session/agents/api.ts";
import {
  type Asked,
  chosen,
  NAMED,
  Refusal,
  runsOn,
} from "../../../src/session/spawn/choice.ts";

const CLAUDE_DEFAULT = "claude-opus-5-5";

interface Model {
  provider: string;
  id: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

/** Models that think at every level a row offers. */
const thinks = { reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } };

function ctx(
  session: {
    model?: { provider: string; id: string };
    thinking?: string;
    available?: Model[];
    known?: Model[];
  } = {},
): ExtensionContext {
  return {
    cwd: "/r/main",
    model: session.model ?? { provider: "openai", id: "gpt-5.5" },
    thinkingLevel: session.thinking ?? "medium",
    modelRegistry: (() => {
      const available = session.available ?? [
        { provider: "openai", id: "gpt-5.5", ...thinks },
        { provider: "openai", id: "gpt-5.5-mini", ...thinks },
        // One that does not think at all.
        { provider: "openai", id: "gpt-4o" },
        { provider: "azure", id: "gpt-5", ...thinks },
        // One that thinks harder than any row offers.
        {
          provider: "anthropic",
          id: "thinker",
          reasoning: true,
          thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
        },
        { provider: "google", id: "gemini-3", ...thinks },
        // An id with a slash of its own.
        { provider: "openrouter", id: "moonshotai/kimi-k2", ...thinks },
        // Never an agent's on pi: a pi child has no such provider.
        { provider: "claude-code", id: "claude-fable-5-2", ...thinks },
      ];
      return {
        getAvailable: () => available,
        // With those that the session has no access to.
        getAll: () => [...available, ...(session.known ?? [])],
      };
    })(),
  } as unknown as ExtensionContext;
}

/** The default row as a session on `openai/gpt-5.5` leaves it unset. */
const onPi: RowChoice = {
  harness: "pi",
  model: "openai/gpt-5.5",
  thinking: "medium",
};
/** The default row of a session on the Claude Code provider. */
const onClaude: RowChoice = {
  harness: "claude",
  model: "claude-fable-5-2",
  thinking: "high",
};

function refusal(base: RowChoice, asked: Asked, session = ctx()): Refusal {
  try {
    chosen(session, base, asked);
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal);
    return error as Refusal;
  }
  throw new Error("it was not refused");
}

describe("what a spawn_agent call runs on", () => {
  it("is what the default row resolves to when the call names nothing, with the provider of a model on pi", () => {
    expect(chosen(ctx(), onPi, {})).toEqual({ ...onPi, provider: "openai" });
    expect(chosen(ctx(), onClaude, {})).toEqual(onClaude);
  });

  it("refuses a model of blanks, or one too long to be a name, and starts on no default for it", () => {
    expect(refusal(onPi, { model: "  " }).message).toBe(
      "No agent was started: the model's name is blank. Leave `model` out for the repository's default, or name one.",
    );
    const long = refusal(onPi, { model: "m".repeat(5000) });
    expect(long.finding).toBe("No agent was started: that is no model's name.");
    expect(long.message.length).toBeLessThan(200);
  });

  it("takes a model the default row's harness offers, there", () => {
    expect(chosen(ctx(), onPi, { model: "google/gemini-3" })).toEqual({
      harness: "pi",
      model: "google/gemini-3",
      provider: "google",
      thinking: "medium",
    });
    expect(chosen(ctx(), onClaude, { model: "claude-haiku-5-5" })).toEqual({
      harness: "claude",
      model: "claude-haiku-5-5",
      thinking: "high",
    });
  });

  it("finds the harness of a model that only another one offers", () => {
    expect(chosen(ctx(), onPi, { model: "claude-opus-5-6" })).toEqual({
      harness: "claude",
      model: "claude-opus-5-6",
      thinking: "medium",
    });
    expect(chosen(ctx(), onClaude, { model: "azure/gpt-5" })).toEqual({
      harness: "pi",
      model: "azure/gpt-5",
      provider: "azure",
      thinking: "high",
    });
  });

  it("takes a model by its id alone where one provider has it, an id with a slash too, and by a provider's old name", () => {
    expect(chosen(ctx(), onPi, { model: "gemini-3" }).model).toBe(
      "google/gemini-3",
    );
    expect(chosen(ctx(), onClaude, { model: "gemini-3" })).toMatchObject({
      harness: "pi",
      model: "google/gemini-3",
    });
    expect(chosen(ctx(), onPi, { model: "moonshotai/kimi-k2" })).toMatchObject({
      model: "openrouter/moonshotai/kimi-k2",
      provider: "openrouter",
    });
    expect(
      chosen(ctx(), onPi, { model: "azure-openai-responses/gpt-5" }).model,
    ).toBe("azure/gpt-5");
  });

  it("refuses an id that two providers have, and names both", () => {
    const session = ctx({
      available: [
        { provider: "openai", id: "gpt-5" },
        { provider: "azure", id: "gpt-5" },
      ],
    });
    const said = refusal(onPi, { model: "gpt-5" }, session);
    expect(said.finding).toBe(
      'No agent was started: more than one model is called "gpt-5".',
    );
    expect(said.message).toBe(
      `${said.finding} They are: openai/gpt-5, azure/gpt-5. Call again with one of them in full, or ask the user which they mean.`,
    );
  });

  it("runs a model of the Claude Code provider on the claude harness, and never on pi", () => {
    expect(
      chosen(ctx(), onPi, { model: "claude-code/claude-fable-5-2" }),
    ).toEqual({
      harness: "claude",
      model: "claude-fable-5-2",
      thinking: "medium",
    });
    expect(
      refusal(onPi, { model: "claude-code/claude-fable-5-2", harness: "pi" })
        .message,
    ).toMatch(
      /^No agent was started: the model "claude-code\/claude-fable-5-2" comes from Claude Code, which an agent on the pi harness cannot reach\. Leave the harness out or name claude, or name a model that pi offers: /,
    );
    // Even there, only what the harness offers.
    expect(refusal(onPi, { model: "claude-code/claude-1" }).finding).toBe(
      'No agent was started: the claude harness offers no model called "claude-1".',
    );
  });

  it("refuses a model nothing offers, with some that are, the likeliest first", () => {
    const said = refusal(onPi, { model: "gpt-6" });
    expect(said.finding).toBe(
      'No agent was started: nothing offers a model called "gpt-6".',
    );
    expect(said.message).toMatch(
      /^No agent was started: nothing offers a model called "gpt-6"\. pi offers: openai\/gpt-5\.5, openai\/gpt-5\.5-mini, openai\/gpt-4o, azure\/gpt-5, anthropic\/thinker, google\/gemini-3, openrouter\/moonshotai\/kimi-k2\. claude offers: .*\. Call again with one that is offered, or ask the user which they mean\.$/,
    );
    // Never a Claude Code provider's model among pi's.
    expect(said.message).not.toContain("claude-code/");
    expect(refusal(onPi, { model: "opus" }).message).toMatch(
      /claude offers: claude-opus-5-6, claude-opus-5-5, /,
    );
  });

  it("pairs no model with a harness that does not offer it", () => {
    expect(
      refusal(onPi, { model: "claude-opus-5-6", harness: "pi" }).finding,
    ).toBe(
      'No agent was started: the pi harness offers no model called "claude-opus-5-6".',
    );
    expect(
      refusal(onPi, { model: "openai/gpt-5.5", harness: "claude" }).finding,
    ).toBe(
      'No agent was started: the claude harness offers no model called "openai/gpt-5.5".',
    );
    expect(
      chosen(ctx(), onPi, { model: "claude-opus-5-6", harness: "claude" }),
    ).toMatchObject({ harness: "claude", model: "claude-opus-5-6" });
  });

  it("refuses a harness that is none, with those there are", () => {
    expect(refusal(onPi, { harness: "codex" }).message).toBe(
      'No agent was started: there is no harness called "codex". The harnesses are: pi, claude. Leave `harness` out unless the user named one.',
    );
  });

  it("bounds the choices a refusal names", () => {
    const available = Array.from({ length: 30 }, (_, index) => ({
      provider: "p",
      id: `m${index}`,
    }));
    const said = refusal(
      { ...onPi, model: "p/m0" },
      { model: "x/y", harness: "pi" },
      ctx({ available }),
    ).message;
    expect(said).toContain(`p/m${NAMED - 1} and ${30 - NAMED} more.`);
    expect(said).not.toContain(`p/m${NAMED},`);
  });

  it("runs a harness that is named alone on the default row's model, or else on its own", () => {
    expect(chosen(ctx(), onPi, { harness: "pi" })).toMatchObject(onPi);
    // Another harness than the row's: its own default, never the row's model.
    expect(chosen(ctx(), onPi, { harness: "claude" })).toEqual({
      harness: "claude",
      model: CLAUDE_DEFAULT,
      thinking: "medium",
    });
    // On pi that is the session's model.
    expect(
      chosen(ctx({ model: { provider: "google", id: "gemini-3" } }), onClaude, {
        harness: "pi",
      }),
    ).toEqual({
      harness: "pi",
      model: "google/gemini-3",
      provider: "google",
      thinking: "high",
    });
  });

  it("refuses pi for a session on the Claude Code provider, whose model pi cannot reach", () => {
    const session = ctx({
      model: { provider: "claude-code", id: "claude-fable-5-2" },
    });
    expect(chosen(session, onClaude, {})).toEqual(onClaude);
    expect(refusal(onClaude, { harness: "pi" }, session).message).toMatch(
      /^No agent was started: this session's model comes from Claude Code, which an agent on the pi harness cannot reach\. Leave the harness out or name claude, or name a model that pi offers: openai\/gpt-5\.5, /,
    );
  });

  it("holds a model nobody named to what is offered too", () => {
    // A default row whose model the registry has no more, or never had.
    const said = refusal({ ...onPi, model: "openai/gpt-gone" }, {});
    expect(said.finding).toBe(
      'No agent was started: the pi harness does not offer "openai/gpt-gone", the model it would run on by default.',
    );
    expect(said.message).toContain("Name a model. pi offers: openai/gpt-5.5,");
  });

  it("looks no inherited model up by its id: one that only another provider has under that id is refused, never run there", () => {
    // A session on a custom id of openai's, which the registry lacks, while
    // a gateway has that very text for an id of its own.
    const session = ctx({
      model: { provider: "openai", id: "gpt-4.1-nano" },
      available: [
        { provider: "openrouter", id: "openai/gpt-4.1-nano", ...thinks },
      ],
    });
    const base = { ...onPi, model: "openai/gpt-4.1-nano" };
    expect(refusal(base, {}, session).finding).toBe(
      'No agent was started: the pi harness does not offer "openai/gpt-4.1-nano", the model it would run on by default.',
    );
    expect(refusal(onClaude, { harness: "pi" }, session).finding).toBe(
      'No agent was started: the pi harness does not offer "openai/gpt-4.1-nano", the model it would run on by default.',
    );
  });

  it("takes a name that begins with a provider for that provider's model, and never for a gateway's id", () => {
    // No access to openai, whose name a gateway has for an id of its own.
    const session = ctx({
      model: { provider: "openrouter", id: "openai/gpt-5.5" },
      available: [
        { provider: "openrouter", id: "openai/gpt-5.5", ...thinks },
        { provider: "openrouter", id: "meta-llama/llama-4", ...thinks },
      ],
      known: [{ provider: "openai", id: "gpt-5.5", ...thinks }],
    });
    const base = { ...onPi, model: "openrouter/openai/gpt-5.5" };
    const said = refusal(base, { model: "openai/gpt-5.5" }, session);
    expect(said.finding).toBe(
      'No agent was started: nothing offers a model called "openai/gpt-5.5".',
    );
    // The gateway's model is offered first, by its whole name.
    expect(said.message).toContain(
      "pi offers: openrouter/openai/gpt-5.5, openrouter/meta-llama/llama-4.",
    );
    expect(said.message).toContain(
      "one that another provider has under this name is called with its own provider first",
    );
    // An id of openai's that no catalog has is openai's all the same.
    expect(refusal(base, { model: "openai/gpt-new" }, session).finding).toBe(
      'No agent was started: nothing offers a model called "openai/gpt-new".',
    );
    const gateway = {
      harness: "pi",
      provider: "openrouter",
      thinking: "medium",
    };
    expect(
      chosen(session, base, { model: "openrouter/openai/gpt-5.5" }),
    ).toEqual({ ...gateway, model: "openrouter/openai/gpt-5.5" });
    // An id whose first part is no provider is an id, slash and all.
    expect(chosen(session, base, { model: "meta-llama/llama-4" })).toEqual({
      ...gateway,
      model: "openrouter/meta-llama/llama-4",
    });
  });

  it("makes up for no cell that the repository stored and that is offered no more", () => {
    // As the default row resolves with a stored model that is gone: the session's.
    const model = { ...onPi, ignored: ["model" as const] };
    expect(refusal(model, {}).message).toMatch(
      /^No agent was started: the model stored as the repository's default is not offered any more\. Name a model: pi offers openai\/gpt-5\.5, .*, or ask the user which the default is to be, and set it with orca_config\.$/,
    );
    expect(refusal(model, { harness: "pi", thinking: "low" }).finding).toBe(
      "No agent was started: the model stored as the repository's default is not offered any more.",
    );
    // A call that takes no model of the row's runs.
    expect(chosen(ctx(), model, { model: "google/gemini-3" }).model).toBe(
      "google/gemini-3",
    );
    expect(chosen(ctx(), model, { harness: "claude" }).harness).toBe("claude");

    const harness = { ...onPi, ignored: ["harness" as const] };
    expect(refusal(harness, {}).message).toBe(
      "No agent was started: the harness stored as the repository's default is not offered any more. Name a harness (pi, claude) or a model, or ask the user which the default is to be, and set it with orca_config.",
    );
    expect(chosen(ctx(), harness, { harness: "pi" }).model).toBe(
      "openai/gpt-5.5",
    );
    expect(chosen(ctx(), harness, { model: "gemini-3" }).model).toBe(
      "google/gemini-3",
    );
    // A level is said as it runs, and stands in for one that is gone.
    expect(chosen(ctx(), { ...onPi, ignored: ["thinking"] }, {}).thinking).toBe(
      "medium",
    );
  });

  it("names no empty list of thinking levels: a model that takes only what no row offers is asked without one", () => {
    // As a model of pi's catalog whose one level is `max`.
    const session = ctx({
      available: [
        {
          provider: "opencode-go",
          id: "kimi-k3",
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: null,
            medium: null,
            high: null,
            max: "max",
          },
        },
      ],
    });
    const base = { ...onPi, model: "opencode-go/kimi-k3" };
    for (const thinking of ["high", "max"])
      expect(refusal(base, { thinking }, session).message).toBe(
        `No agent was started: opencode-go/kimi-k3 takes no thinking level "${thinking}" here. It takes none that can be named: leave \`thinking\` out, and it runs at its own level, or name another model.`,
      );
    expect(chosen(session, base, {}).thinking).toBe("max");
  });

  it("repeats a name on one line, whatever it holds", () => {
    const name = "no\n\n\n\nsuch\t model";
    for (const asked of [
      { model: name },
      { harness: name },
      { thinking: name },
    ])
      expect(refusal(onPi, asked).finding).toContain('"no such model"');
  });

  it("starts nothing where nothing says a model: an agent is held to one", () => {
    expect(refusal({ ...onPi, model: null }, {}).message).toMatch(
      /^No agent was started: nothing says which model the pi harness would run\. Name a model\. pi offers: /,
    );
  });

  it("takes a thinking level the model takes, and refuses another with those it takes", () => {
    expect(chosen(ctx(), onPi, { thinking: "xhigh" }).thinking).toBe("xhigh");
    expect(
      refusal(onPi, { model: "openai/gpt-4o", thinking: "high" }).message,
    ).toBe(
      'No agent was started: openai/gpt-4o takes no thinking level "high" here. It takes: off. Call again with one that is offered, or ask the user which they mean.',
    );
    // What it names is what it takes: never a level that the call cannot ask for.
    expect(
      refusal(onPi, { model: "anthropic/thinker", thinking: "max" }).message,
    ).toBe(
      'No agent was started: anthropic/thinker takes no thinking level "max" here. It takes: minimal, low, medium, high, xhigh. Call again with one that is offered, or ask the user which they mean.',
    );
    expect(chosen(ctx(), onPi, { model: "gpt-4o", thinking: "off" })).toEqual({
      harness: "pi",
      model: "openai/gpt-4o",
      provider: "openai",
      thinking: "off",
    });
    expect(refusal(onClaude, { thinking: "max" }).message).toBe(
      'No agent was started: the claude harness takes no thinking level "max" here. It takes: off, minimal, low, medium, high, xhigh. Call again with one that is offered, or ask the user which they mean.',
    );
  });

  it("says the level that really runs where none was named: what pi makes of the default for that model", () => {
    // The row's medium, on a model that does not think.
    expect(chosen(ctx(), onPi, { model: "openai/gpt-4o" }).thinking).toBe(
      "off",
    );
    // No level in the row: the session's, as the spawn inherits it.
    expect(
      chosen(ctx({ thinking: "low" }), { ...onPi, thinking: null }, {})
        .thinking,
    ).toBe("low");
    expect(
      chosen(
        ctx({ thinking: "low" }),
        { ...onPi, thinking: null },
        { model: "claude-opus-5-6" },
      ).thinking,
    ).toBe("low");
  });

  it("says in words what a choice runs on", () => {
    expect(runsOn({ ...onPi, model: "openai/gpt-5.5" })).toBe(
      "openai/gpt-5.5, medium thinking",
    );
    expect(runsOn({ ...onClaude, model: "claude-fable-5-2" })).toBe(
      "claude-fable-5-2 on Claude Code, high thinking",
    );
    expect(
      runsOn({ harness: "pi", model: "openai/gpt-5.5", thinking: null }),
    ).toBe("openai/gpt-5.5");
  });
});
