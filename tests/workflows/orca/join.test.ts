import {
  initTheme,
  type ToolDefinition,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { createConversationView } from "../../../src/core/conversation/api.ts";
import { ChipLines, chip } from "../../../src/core/notice/api.ts";
import { type CallGroups, ReplyCalls } from "../../../src/core/shell/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
import { OBJECTIVE } from "../../../src/workflows/orca/notice.ts";
import {
  refusal,
  refusals,
  shownError,
} from "../../../src/workflows/orca/refusals.ts";
import {
  healthPresentation,
  healthToolPresentation,
  hubPresentation,
  objectivePresentation,
  registerHubRows,
  toolPresentation,
  writesLine,
} from "../../../src/workflows/orca/renderers.ts";
import {
  FakeSession,
  follow,
  plain,
  theme,
} from "../../core/conversation/fixture.ts";

beforeAll(() => initTheme("dark"));

/** A tool's row as Pi's chat draws it, every line of it. */
function chatRow(
  renderers: unknown,
  args: unknown,
  result?: { text?: string; details?: unknown; isError?: boolean },
  { partial = false, expanded = false } = {},
) {
  const component = new ToolExecutionComponent(
    "tool",
    "1",
    args,
    {},
    renderers as never,
    { requestRender: () => {} } as never,
    "/r",
  );
  if (result)
    component.updateResult(
      {
        content: [{ type: "text", text: result.text ?? "{}" }],
        details: result.details,
        isError: result.isError ?? false,
      },
      partial,
    );
  component.setExpanded(expanded);
  return plain(component.render(60)).map((line) => line.trim());
}

describe("an objective or hub tool's row", () => {
  /** What the row says between its paddings. */
  const row = (text: string, isError = false, isPartial = false) => {
    const lines = chatRow(
      toolPresentation("Look"),
      {},
      { text, isError },
      { partial: isPartial },
    );
    // As Pi's own box: a row of spacing, then one of padding on either side.
    expect([lines[0], lines[1], lines.at(-1)]).toEqual(["", "", ""]);
    return lines.slice(2, -1);
  };

  it("has one empty row between its title and what came of it", () => {
    const title = "OBJECTIVE  Look";
    expect(row("Two objectives")).toEqual([title, "", "Two objectives"]);
    expect(row("No such objective", true)).toEqual([
      title,
      "",
      "No such objective",
    ]);
    expect(row("", false, true)).toEqual([title, "", "Working…"]);
    expect(row("\n \nNo", true)).toEqual([title, "", "No"]);
    expect(row(" \n", true)).toEqual([title]);
    expect(row("")).toEqual([title]);
  });

  it("is the box Pi puts around a tool's renderers, colors and all", () => {
    /** Every line as the terminal gets it, in each state a row goes through. */
    const states = (definition: unknown) =>
      [undefined, true, false].flatMap((partial) =>
        [false, true].flatMap((isError) => {
          const component = new ToolExecutionComponent(
            "hub_look",
            "1",
            {},
            {},
            definition as never,
            { requestRender: () => {} } as never,
            "/r",
          );
          if (partial !== undefined)
            component.updateResult(
              { content: [{ type: "text", text: "Two\nobjectives" }], isError },
              partial,
            );
          return [component.render(60), component.render(9)];
        }),
      );
    // The same title and result in Pi's own shell, which only cannot draw nothing.
    const boxed: Pick<ToolDefinition, "renderCall" | "renderResult"> = {
      renderCall: (_args, theme) =>
        new ChipLines(
          `${chip(theme, OBJECTIVE)} `,
          theme.fg("toolTitle", theme.bold("Look")),
        ),
      renderResult: (_output, { isPartial }, theme, context) =>
        new Text(
          `\n${theme.fg(context.isError ? "error" : "muted", context.isError || !isPartial ? "Two\nobjectives" : "Working…")}`,
          0,
          0,
        ),
    };
    expect(states(toolPresentation("Look"))).toEqual(states(boxed));
  });

  it("keeps none of the rows drawn before it, and draws its result by itself too", () => {
    const { tools } = objectiveRenderers();
    const component = new ToolExecutionComponent(
      "obj_update",
      "1",
      {},
      {},
      tools.obj_update as never,
      { requestRender: () => {} } as never,
      "/r",
    );
    for (const title of ["a", "ab", "abc"]) {
      component.updateArgs({ write: { title } });
      component.render(60);
    }
    // Pi hands each renderer the component before it.
    const { callRendererComponent: row } = component as unknown as {
      callRendererComponent: object;
    };
    expect(
      Object.values(row).filter(
        (value) => value?.constructor === row.constructor,
      ),
    ).toEqual([]);
    expect(JSON.stringify(row)).not.toContain("lastComponent");
    // As an export asks for it: the call first, drawn at once, then the result.
    const plainest = {
      ...theme,
      style: (text: string) => text,
      inverse: (text: string) => text,
    } as unknown as typeof theme;
    const context = {
      state: {},
      args: { write: {} },
      outputPad: 1,
      isPartial: false,
      isError: false,
      expanded: false,
    };
    const lines = (part?: { render(width: number): readonly string[] }) =>
      plain(part?.render(60) ?? []).map((line) => line.trim());
    expect(
      lines(
        tools.obj_update?.renderCall?.({} as never, plainest, context as never),
      ),
    ).toEqual(["", "OBJECTIVE  Update", ""]);
    expect(
      lines(
        tools.obj_update?.renderResult?.(
          { content: [], details: { summary: "Spec · R1 added" } },
          { expanded: false, isPartial: false },
          plainest,
          context as never,
        ),
      ),
    ).toEqual(["", "Spec · R1 added", ""]);
  });

  it("is drawn before its result, and names the agents' models alone", () => {
    expect(chatRow(toolPresentation("Look"), {})).toEqual([
      "",
      "",
      "OBJECTIVE  Look",
      "",
    ]);
    const { tools } = objectiveRenderers();
    const started = { summary: "Planning started", models: ["a/opus"] };
    expect(chatRow(tools.obj_plan, {}, { details: started })[2]).toBe(
      "OBJECTIVE  Plan · opus",
    );
    expect(
      chatRow(tools.obj_plan, {}, { details: { summary: "Nothing planned" } }),
    ).toEqual(["", "", "OBJECTIVE  Plan", "", "Nothing planned", ""]);
  });
});

describe("a row that only read or loaded instructions", () => {
  const { tools } = objectiveRenderers();
  const read = { summary: "Objective · decisions", models: ["a/opus"] };

  it("leaves nothing on screen, running or done", () => {
    for (const name of ["obj_context", "obj_interview", "obj_settle"]) {
      expect(chatRow(tools[name], {})).toEqual([]);
      expect(chatRow(tools[name], {}, {}, { partial: true })).toEqual([]);
      expect(chatRow(tools[name], {}, { details: read })).toEqual([]);
      expect(
        chatRow(tools[name], {}, { details: read }, { expanded: true }),
      ).toEqual([]);
    }
    const args = { objective: "main:two-files", read: "decisions" };
    expect(chatRow(tools.obj_update, args, { details: read })).toEqual([]);
    // One a saved conversation holds without details, or with others.
    expect(chatRow(tools.obj_update, args, {})).toEqual([]);
    expect(chatRow(tools.obj_update, args, { details: "old" })).toEqual([]);
    expect(chatRow(tools.obj_update, { ...args, write: null }, {})).toEqual([]);
  });

  it("leaves no row of a start that approved a plan, which the plan's row says, and keeps any other", () => {
    const approved = { summary: "Plan 1 approved · Build started", told: true };
    // In Pi's own chat: its title while it runs, then nothing.
    expect(chatRow(tools.obj_start, {}, {}, { partial: true })).not.toEqual([]);
    expect(chatRow(tools.obj_start, {}, { details: approved })).toEqual([]);
    expect(
      chatRow(tools.obj_start, {}, { details: approved }, { expanded: true }),
    ).toEqual([]);
    // One that approved nothing, and one that failed.
    expect(
      chatRow(tools.obj_start, {}, { details: { summary: "Build started" } }),
    ).toEqual(["", "", "OBJECTIVE  Start", "", "Build started", ""]);
    expect(
      chatRow(tools.obj_start, {}, { text: "No plan waits", isError: true }),
    ).toEqual(["", "", "OBJECTIVE  Start", "", "No plan waits", ""]);
  });

  it("draws no row of a health signal, whose receipt is the model's", () => {
    const signal = healthPresentation();
    expect(chatRow(signal, { what: "odd" })).toEqual([]);
    expect(
      chatRow(signal, { what: "odd" }, { text: "Noted. Carry on." }),
    ).toEqual([]);
    expect(
      chatRow(
        signal,
        { what: "odd" },
        { text: "Noted. Carry on." },
        { expanded: true },
      ),
    ).toEqual([]);
  });

  it("says a refusal in the user's words, and keeps the model's for the model", () => {
    // What `obj_start` throws tells the model what to do next.
    expect(refusal(refusals.planUnseen).message).toBe(
      refusals.planUnseen.model,
    );
    const lines = chatRow(
      tools.obj_start,
      {},
      { text: refusals.planUnseen.model, isError: true },
      { expanded: true },
    ).join(" ");
    expect(lines).toContain("your message was not sent with this plan");
    expect(lines).not.toContain("Do not try again");
    expect(lines).not.toContain("obj_start");
    // Every refusal has both, and none shows the model's instructions.
    for (const one of Object.values(refusals)) {
      expect(shownError(one.model)).toBe(one.user);
      expect(one.user).not.toMatch(/obj_|health_answer|Do not try|this turn/);
    }
    // Any other failure is shown as it is.
    expect(shownError("No plan waits")).toBe("No plan waits");
    // The row of a reply to the proposed setup is health's.
    expect(
      chatRow(
        healthToolPresentation("health_answer"),
        { reply: "install-both" },
        { text: refusals.doctorUnseen.model, isError: true },
      ).slice(2, -1),
    ).toEqual([
      "HEALTH  Answer",
      "",
      "Nothing was installed: your message was not sent with the",
      "proposed setup in front of you. Look at it in the chat,",
      "then reply again.",
    ]);
    // A look leaves no row, a fix and a mark one each.
    expect(
      chatRow(healthToolPresentation("health_look"), {}, { text: "{}" }),
    ).toEqual([]);
    expect(
      chatRow(healthToolPresentation("health_fix"), { id: "setup" })[2],
    ).toBe("HEALTH  Fix");
    expect(
      chatRow(healthToolPresentation("health_mark"), {
        mark: "done",
        id: "H-1",
      })[2],
    ).toBe("HEALTH  Mark");
  });

  it("shows a write once its arguments name one, and never before", () => {
    // As they stream in: nothing says yet that it writes.
    expect(chatRow(tools.obj_update, {})).toEqual([]);
    expect(chatRow(tools.obj_update, { objective: "main:two" })).toEqual([]);
    expect(chatRow(tools.obj_update, { write: {} })).toEqual([
      "",
      "",
      "OBJECTIVE  Update",
      "",
    ]);
    const details = { summary: "Spec · R3, R4 added · G1 changed" };
    expect(
      chatRow(tools.obj_update, { write: { title: "T" } }, { details }),
    ).toEqual(["", "", "OBJECTIVE  Update", "", details.summary, ""]);
    // A saved row without details keeps what the model was told.
    expect(
      chatRow(tools.obj_update, { write: {} }, { text: "Saved" }).slice(2, -1),
    ).toEqual(["OBJECTIVE  Update", "", "Saved"]);
    expect(
      chatRow(tools.obj_decide, {}, { text: "Saved", details: {} }).slice(
        2,
        -1,
      ),
    ).toEqual(["OBJECTIVE  Decision", "", "Saved"]);
  });

  it("says a failure in one line, and the whole error only when expanded", () => {
    const text =
      'Nothing was saved: requirements changed since you read it. Read again with obj_update {read: "objective"}, apply your change.\nThen write.';
    const failed = { text, isError: true };
    for (const args of [{ write: {} }, { read: "objective" }])
      expect(chatRow(tools.obj_update, args, failed)).toEqual([
        "",
        "Update failed · Nothing was saved: requirements changed",
        "since you read it",
      ]);
    const open = chatRow(tools.obj_update, {}, failed, { expanded: true });
    expect(open.slice(0, 3)).toEqual(chatRow(tools.obj_update, {}, failed));
    expect(open.slice(3).join(" ")).toBe(text.replace("\n", " "));
    expect(chatRow(tools.obj_decide, {}, failed)[1]).toMatch(
      /^Decision failed · Nothing was saved/,
    );
    expect(
      chatRow(tools.obj_context, {}, { text: "No objective", isError: true }),
    ).toEqual(["", "Context failed · No objective"]);
    expect(chatRow(tools.obj_settle, {}, { text: " ", isError: true })).toEqual(
      ["", "Settle failed"],
    );
    const long = chatRow(
      tools.obj_decide,
      {},
      { text: "x".repeat(400), isError: true },
    );
    expect(long.join("")).toMatch(/^Decision failed ·\s?x{99}…$/);
    // What the user acts through says its error in full.
    expect(chatRow(tools.obj_start, {}, failed).slice(2, 5)).toEqual([
      "OBJECTIVE  Start",
      "",
      "Nothing was saved: requirements changed since you read it.",
    ]);
  });
});

describe("the hub's tools", () => {
  it("leave no row for a look, and one line when it failed", () => {
    const look = hubPresentation("hub_look");
    const found = { text: "{}", details: { summary: "2 objectives" } };
    expect(chatRow(look, {})).toEqual([]);
    expect(chatRow(look, { objective: "two" }, found)).toEqual([]);
    expect(chatRow(look, {}, found, { partial: true })).toEqual([]);
    expect(chatRow(look, {}, found, { expanded: true })).toEqual([]);
    const failed = { text: "No objective nope. More.", isError: true };
    expect(chatRow(look, {}, failed)).toEqual([
      "",
      "Look failed · No objective nope",
    ]);
    // What acts keeps its row.
    expect(chatRow(hubPresentation("hub_send"), {})[2]).toBe(
      "OBJECTIVE  Message",
    );
  });

  it("draw in a chat Pi made before the session registered them", () => {
    let resolver: ((name: string, next: () => unknown) => unknown) | undefined;
    registerHubRows({
      registerToolRenderer: (given) => {
        resolver = given as typeof resolver;
      },
    });
    const none = () => undefined;
    expect(chatRow(resolver?.("hub_look", none), {}, { text: "{}" })).toEqual(
      [],
    );
    expect(chatRow(resolver?.("hub_start", none), {})[2]).toBe(
      "OBJECTIVE  Start",
    );
    // What a chat from before the reply's tool was renamed has of it draws as it did.
    expect(
      chatRow(resolver?.("orca_doctor", none), { reply: "decline" })[2],
    ).toBe("ORCA  Doctor");
    // Another tool, and one that is registered, are left alone.
    expect(resolver?.("bash", none)).toBeUndefined();
    const own = {};
    expect(resolver?.("hub_look", () => own)).toBe(own);
  });
});

describe("objective calls in a row", () => {
  const { tools } = objectiveRenderers();
  const result = (summary: string, model = "a/opus") => ({
    content: [{ type: "text" as const, text: "{}" }],
    details: { summary, models: [model] },
    isError: false,
  });

  it("join as one row with a line each", () => {
    expect(
      tools.obj_investigate?.join?.([result("One"), result("Two")]),
    ).toMatchObject({ details: { summary: "One\nTwo", models: ["a/opus"] } });
    expect(tools.obj_context?.join).toBeUndefined();
    // What writes the objective shares a row per reply instead.
    for (const name of ["obj_decide", "obj_update"]) {
      expect(tools[name]?.join).toBeUndefined();
      expect(tools[name]?.grouped?.kind).toBe("objective writes");
    }
    expect(tools.obj_update?.grouped?.counts({ read: "objective" })).toBe(
      false,
    );
    expect(tools.obj_update?.grouped?.counts({ write: {} })).toBe(true);
  });

  it("stay apart when another model made one", () => {
    expect(
      tools.obj_investigate?.join?.([result("One"), result("Two", "a/fable")]),
    ).toBeUndefined();
  });

  it("keep a reader in place, under one title and one empty row", async () => {
    // From each row of the second call, which is about to join the first:
    // until its result is there, it is the row of a call that was cut off.
    for (const down of [0, 1]) {
      const session = new FakeSession();
      const c = follow(session);
      await c.attach(session);
      const view = createConversationView(c, {
        requestRender: () => {},
        renderers: objectiveRenderers(),
      });
      const seen = (height = 12) =>
        plain(view.render(60, height, theme)).map((line) => line.trim());
      const decided = (toolCallId: string, summary: string) =>
        session.message({
          role: "toolResult",
          toolCallId,
          toolName: "obj_investigate",
          ...result(summary),
        });
      session.reply("", ["c1", "obj_investigate", {}]);
      decided("c1", "One");
      session.reply("", ["c2", "obj_investigate", {}]);
      session.emit("message_start", {
        message: { role: "assistant", content: [] },
      });
      session.delta("text_start", 0);
      const lines = Array.from({ length: 50 }, (_, i) => `a${i}`);
      session.delta("text_delta", 0, { delta: lines.join("\n\n") });
      seen();
      view.toStart();
      // Past the first call: its spacing, paddings, title, empty row and line.
      view.scrollBy(6 + down);
      const at = seen().indexOf("a0");
      expect(at).toBe(7 - down);
      decided("c2", "Two");
      expect(seen().indexOf("a0")).toBe(at);
      expect(view.following).toBe(false);
      view.toStart();
      expect(seen().slice(2, 7)).toEqual([
        "OBJECTIVE  Investigate · opus",
        "",
        "One",
        "Two",
        "",
      ]);
      view.dispose();
    }
  });

  it("join over a call between them that draws nothing, which leaves no row", async () => {
    type Call = [
      id: string,
      name: string,
      args: object,
      summary: string,
      told?: boolean,
    ];
    /** A conversation of these calls on screen, between a message and a reply. */
    const shown = async (calls: Call[], failed = false) => {
      const session = new FakeSession();
      const c = follow(session);
      await c.attach(session);
      const view = createConversationView(c, {
        requestRender: () => {},
        renderers: objectiveRenderers(),
      });
      session.user("Go");
      for (const [id, name, args, summary, told] of calls) {
        session.reply("", [id, name, args]);
        session.message({
          role: "toolResult",
          toolCallId: id,
          toolName: name,
          content: [{ type: "text" as const, text: "{}" }],
          details: { summary, ...(told ? { told } : {}) },
          isError: false,
        });
      }
      if (failed) {
        // A read that failed is a row of its own.
        session.reply("", ["c9", "obj_update", { read: "objective" }]);
        session.message({
          role: "toolResult",
          toolCallId: "c9",
          toolName: "obj_update",
          content: [
            { type: "text" as const, text: "Objective two is archived." },
          ],
          isError: true,
        });
      }
      session.reply("Done");
      const rows = plain(view.render(60, 40, theme)).map((line) => line.trim());
      view.dispose();
      return rows;
    };
    const first: Call = [
      "c2",
      "obj_update",
      { write: { title: "T" } },
      "Spec · R1 added",
    ];
    const second: Call = [
      "c5",
      "obj_update",
      { write: { title: "T" } },
      "Spec · G1 changed",
    ];
    const quiet = await shown([
      ["c0", "obj_context", {}, "Context refreshed"],
      ["c1", "obj_update", { read: "objective" }, "Objective · objective"],
      first,
      ["c3", "obj_update", { read: "decisions" }, "Objective · decisions"],
      ["c4", "obj_settle", {}, "Decided for the build"],
      second,
      ["c6", "obj_update", {}, "Two files · 1 requirement"],
    ]);
    // Row for row what the two writes alone leave.
    expect(quiet).toEqual(await shown([first, second]));
    // One line for both, with no box around it.
    const at = quiet.indexOf("OBJECTIVE  Spec · R1 added · G1 changed");
    expect(quiet.slice(at - 1, at + 3)).toEqual([
      "",
      "OBJECTIVE  Spec · R1 added · G1 changed",
      "",
      "Done",
    ]);
    expect(quiet.filter((row) => row.includes("OBJECTIVE"))).toHaveLength(1);
    expect(await shown([])).toEqual(
      await shown([["c0", "obj_interview", {}, "Interview · the whole spec"]]),
    );
    // A start that approved a plan, which the plan's own row says: none of
    // its own, where one that approved nothing keeps it.
    const start = "Plan 1 approved · Build started · P1, P2";
    expect(await shown([["c0", "obj_start", {}, start, true]])).toEqual(
      await shown([]),
    );
    expect(
      await shown([["c0", "obj_start", {}, "Build started · P1"]]),
    ).toEqual(
      expect.arrayContaining(["OBJECTIVE  Start", "Build started · P1"]),
    );
    const failed = await shown([first], true);
    const line = failed.indexOf("Update failed · Objective two is archived");
    expect(failed.slice(line - 2, line + 3)).toEqual([
      "OBJECTIVE  Spec · R1 added",
      "",
      "Update failed · Objective two is archived",
      "",
      "Done",
    ]);
  });

  it("say what a reply decided and changed in one row, by id", async () => {
    const session = new FakeSession();
    const c = follow(session);
    await c.attach(session);
    const view = createConversationView(c, {
      requestRender: () => {},
      renderers: objectiveRenderers(),
    });
    const rows = () =>
      plain(view.render(100, 60, theme))
        .map((line) => line.trim())
        .filter(
          (line) => line.includes("OBJECTIVE") || line.includes("failed"),
        );
    const wrote = (
      id: string,
      name: string,
      summary: string,
      isError = false,
    ) => {
      session.reply("", [id, name, name === "obj_update" ? { write: {} } : {}]);
      session.message({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [
          { type: "text" as const, text: isError ? "Refused. No." : "{}" },
        ],
        ...(isError ? {} : { details: { summary } }),
        isError,
      });
    };
    session.user("Go");
    // One alone keeps saying what was decided.
    wrote("c1", "obj_decide", "D2 decided · Keep the old flag");
    expect(rows()).toEqual(["OBJECTIVE  D2 decided · Keep the old flag"]);
    session.reply("Then the others.");
    wrote("c2", "obj_decide", "D3 decided · No");
    wrote("c3", "obj_update", "Spec · R4 added · G1 changed");
    wrote("c4", "obj_decide", "D6 open · Which port?");
    wrote("c5", "obj_decide", "D4 decided · Yes");
    wrote("c6", "obj_update", "Spec · R5 added · title changed");
    wrote("c7", "obj_decide", "", true);
    expect(rows()).toEqual([
      "OBJECTIVE  D2, D3, D4 decided · D6 open · R4, R5 added · G1 changed · title changed · 1 failed",
    ]);
    // The next reply has its own row; one that failed alone says why.
    session.user("And");
    wrote("c8", "obj_decide", "", true);
    expect(rows()).toEqual([
      "OBJECTIVE  D2, D3, D4 decided · D6 open · R4, R5 added · G1 changed · title changed · 1 failed",
      "Decision failed · Refused",
    ]);
    // Opened, every one is there in full.
    view.setToolsExpanded(true);
    const open = plain(view.render(100, 200, theme)).join("\n");
    for (const said of [
      "D2 decided · Keep the old flag",
      "D3 decided · No",
      "D6 open · Which port?",
      "Spec · R5 added · title changed",
      "Refused. No.",
    ])
      expect(open).toContain(said);
    view.dispose();
  });
});

describe("what several writes of a reply came to", () => {
  it("names decisions by state and the spec's entries by what became of them", () => {
    expect(writesLine(["D2 decided · Yes"])).toBe("D2 decided · Yes");
    expect(writesLine(["D2 decided · Yes"], 1)).toBe(
      "D2 decided · Yes · 1 failed",
    );
    expect(
      writesLine([
        "D2 decided · Yes",
        "D6 open · Which?",
        undefined,
        "D3 decided · No",
        // Written again, its last state counts.
        "D6 deferred · Which?",
      ]),
    ).toBe("D2, D3 decided · D6 deferred");
    expect(
      writesLine([
        "Spec · R1, R2 added · C1 removed · requirements reordered",
        "Spec · nothing changed",
        "Spec · R3 added · 2 non-goals added · R1 changed",
      ]),
    ).toBe(
      "Spec · R1, R2, R3 added · C1 removed · R1 changed · 2 non-goals added · requirements reordered",
    );
    expect(
      writesLine(["Spec · nothing changed", "Spec · nothing changed"]),
    ).toBe("Spec · nothing changed");
    expect(writesLine([undefined, undefined], 2)).toBe("2 failed");
    // A non-goal has no id: each write counts its own.
    expect(
      writesLine(["Spec · 1 non-goal added", "Spec · 1 non-goal added"]),
    ).toBe("Spec · 2 non-goals added");
    // Results that came and say nothing, as old ones whose details are gone.
    expect(writesLine(["", ""])).toBe("2 writes");
    expect(writesLine(["", "D1 decided · Yes"])).toBe("D1 decided");
    // A line of another shape is kept as it is.
    expect(writesLine(["Something else", "D1 decided · Yes"])).toBe(
      "D1 decided · Something else",
    );
  });
});

describe("the writes of a reply in Pi's own chat", () => {
  it("share the row of the last, and hear each result as its row gets it", () => {
    const replies = new ReplyCalls();
    const groups: CallGroups = {
      of: (id) => replies.of(id, false),
      drawn: (id, row) => {
        replies.expand(id, row.expanded);
        replies.call(id);
      },
      noted: (id, details) =>
        replies.note(id, (details as { summary: string }).summary),
    };
    const made = (id: string, summary: string, waiting: string) => {
      const component = new ToolExecutionComponent(
        "obj_decide",
        id,
        {},
        {},
        objectivePresentation("obj_decide", groups) as never,
        { requestRender: () => {} } as never,
        "/r",
      );
      const drawn = () => plain(component.render(60)).map((row) => row.trim());
      expect(drawn().at(-1)).toBe(waiting);
      component.updateResult({
        content: [{ type: "text", text: "{}" }],
        details: { summary },
        isError: false,
      });
      return { component, drawn };
    };
    const first = made("1", "D1 decided · Yes", "OBJECTIVE  Decision…");
    expect(first.drawn()).toEqual(["", "OBJECTIVE  D1 decided · Yes"]);
    // While the next one runs, the row says what the reply wrote so far.
    const second = made("2", "D2 open · Which?", "OBJECTIVE  D1 decided · Yes");
    expect(first.drawn()).toEqual([]);
    expect(second.drawn()).toEqual(["", "OBJECTIVE  D1 decided · D2 open"]);
    // A click on the row opens them all.
    second.component.setExpanded(true);
    expect(first.drawn().join("\n")).toContain("D1 decided · Yes");
    expect(second.drawn().join("\n")).toContain("D2 open · Which?");
    // Without anybody who groups them, each is the row it was.
    expect(
      chatRow(
        objectivePresentation("obj_decide"),
        {},
        { details: { summary: "D1 decided · Yes" } },
      ).slice(2, 5),
    ).toEqual(["OBJECTIVE  Decision", "", "D1 decided · Yes"]);
  });
});
