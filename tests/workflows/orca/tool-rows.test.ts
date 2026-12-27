import {
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { createConversationView } from "../../../src/core/conversation/api.ts";
import { type CallGroups, ReplyCalls } from "../../../src/core/shell/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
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
  toolResult,
  writesLine,
} from "../../../src/workflows/orca/renderers.ts";
import {
  FakeSession,
  follow,
  plain,
  theme,
} from "../../core/conversation/fixture.ts";
import { drawnCall } from "../../core/shell/drawn.ts";

beforeAll(() => initTheme("dark"));

/** A tool's row as Pi's chat draws it, every line of it. */
function chatRow(
  renderers: unknown,
  args: unknown,
  result?: { text?: string; details?: unknown; isError?: boolean },
  { partial = false, expanded = false, width = 60 } = {},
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
  // Without the empty row before it, which a row that is there has.
  const [blank, ...rows] = plain(component.render(width));
  expect(blank).toBe(rows.length ? "" : undefined);
  return rows;
}

describe("an objective or hub tool's row", () => {
  it("is there for a call that its session ended before, where another leaves none", () => {
    // What it decided is said elsewhere once it did.
    const settle = objectivePresentation("obj_settle");
    const args = { id: "D1", answer: "yes" };
    expect(drawnCall(settle, undefined, { args })).toEqual([]);
    expect(drawnCall(settle, { details: {} }, { args })).toEqual([]);
    for (const expanded of [false, true])
      expect(drawnCall(settle, "lost", { args, expanded })).toEqual([
        "",
        " Obj    ! Settle · without a result",
      ]);
  });

  it("is what came of the call, in one line, and only its label before that", () => {
    const look = toolPresentation("obj_look", "Look");
    const done = { details: { summary: "Two objectives\nOne is archived" } };
    expect(chatRow(look, {})).toEqual([" Obj    … Look"]);
    expect(chatRow(look, {}, {}, { partial: true })).toEqual([
      " Obj    … Look",
    ]);
    expect(chatRow(look, {}, done)).toEqual([" Obj      Two objectives"]);
    // Opened, whatever else it says.
    expect(chatRow(look, {}, done, { expanded: true })).toEqual([
      " Obj      Two objectives",
      "          One is archived",
    ]);
    // What the model was told is never the row: an old result has only that.
    expect(chatRow(look, {}, { text: "Saved" })).toEqual([" Obj      Look"]);
  });

  it("marks what the user has to see to, and says all of it", () => {
    const { details } = toolResult(
      {},
      "Created · Two files · its session did not start: no model. To start it: /obj open two-files\nfeature/two-files",
      { look: true },
    );
    expect(chatRow(hubPresentation("hub_new"), {}, { details })).toEqual([
      " Obj    ! Created · Two files · its session did not start:",
      "          no model. To start it: /obj open two-files",
    ]);
  });

  it("says of a planning that was asked for no command in the row, which opened has it", () => {
    const { details } = toolResult(
      {},
      "Planning Two files\nTo approve its plan: /obj open two-files",
    );
    const start = hubPresentation("hub_start");
    expect(chatRow(start, {}, { details })).toEqual([
      " Obj      Planning Two files",
    ]);
    expect(chatRow(start, {}, { details }, { expanded: true })).toEqual([
      " Obj      Planning Two files",
      "          To approve its plan: /obj open two-files",
    ]);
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
  });

  it("names the agents' models alone, and gives them up first", () => {
    const { tools } = objectiveRenderers();
    const details = { summary: "Planning started", models: ["a/opus"] };
    const row = (width?: number) =>
      chatRow(tools.obj_plan, {}, { details }, width ? { width } : {});
    expect(row()).toEqual([" Obj      Planning started · opus"]);
    expect(row(30)).toEqual([" Obj      Planning started"]);
    expect(
      chatRow(
        tools.obj_research,
        {},
        { details: { models: ["a/opus"] } },
        { partial: true },
      ),
    ).toEqual([" Obj    … Research · opus"]);
  });
});

describe("a message that carries the objective's context", () => {
  const context = (details: object, expanded: boolean) => {
    const message = objectiveRenderers().messages.get("orca:context");
    const component = message?.(
      { customType: "orca:context", details } as never,
      { expanded, outputPad: 1 } as never,
      theme,
    );
    return plain(component?.render(60) ?? []);
  };

  it("is one line until it is opened, but for a warning", () => {
    const summary =
      "Investigation 2 completed · Does /reload reset the settings of the terminal?";
    expect(context({ summary }, false)).toEqual([
      " Obj      Investigation 2 completed · Does /reload reset…",
    ]);
    expect(context({ summary }, true)).toHaveLength(2);
    const failed = {
      summary: "Audit failed",
      more: "Is it all there?",
      level: "warning",
    };
    expect(context(failed, false)).toEqual([" Obj    ! Audit failed"]);
    expect(context(failed, true)).toEqual([
      " Obj    ! Audit failed",
      "          Is it all there?",
    ]);
  });

  it("has the question of an older investigation, and no older instructions", () => {
    const old = (summary: string) =>
      context({ summary, request: "Does it reset?" }, true);
    expect(old("Investigation 2 completed")).toEqual([
      " Obj      Investigation 2 completed",
      "          Does it reset?",
    ]);
    expect(old("Loaded · Two files")).toEqual([" Obj      Loaded · Two files"]);
    // One that failed keeps all that it says, closed too.
    const summary =
      "Planning failed: the planner's plan broke the rules of a plan twice, so there is none. /obj start tries again.";
    const failed = context({ summary, request: "Tell the user." }, false);
    expect(failed[0]).toMatch(/^ Obj {4}! Planning failed/);
    expect(failed.join(" ")).toMatch(/\/obj\s+start tries again\./);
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
    ).toEqual([" Obj      Build started"]);
    expect(
      chatRow(tools.obj_start, {}, { text: "No plan waits", isError: true }),
    ).toEqual([" Obj    ✕ Start failed · No plan waits"]);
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
    )
      .map((line) => line.trim())
      .join(" ");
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
      ),
    ).toEqual([
      " Health ✕ Answer failed · Nothing was installed: your",
      "          message was not sent with the proposed setup in",
      "          front of you. Look at it in the chat, then reply",
      "          again.",
    ]);
    // A look leaves no row, a fix and a mark one each.
    expect(
      chatRow(healthToolPresentation("health_look"), {}, { text: "{}" }),
    ).toEqual([]);
    expect(
      chatRow(healthToolPresentation("health_fix"), { id: "setup" }),
    ).toEqual([" Health … Fix"]);
    expect(
      chatRow(healthToolPresentation("health_mark"), {
        mark: "done",
        id: "H-1",
      }),
    ).toEqual([" Health … Mark"]);
  });

  it("says all of a refusal that tells the user what to type, closed too", () => {
    const text =
      "P1 cannot resume: it moved.\ngit -C /w/two-files reset --soft abc\nThen /obj start goes on. Nothing was changed.";
    for (const width of [100, 60])
      expect(
        chatRow(tools.obj_start, {}, { text, isError: true }, { width }),
      ).toEqual([
        " Obj    ✕ Start failed · P1 cannot resume: it moved.",
        "          git -C /w/two-files reset --soft abc",
        "          Then /obj start goes on. Nothing was changed.",
      ]);
  });

  it("shows a write once its arguments name one, and never before", () => {
    // As they stream in: nothing says yet that it writes.
    expect(chatRow(tools.obj_update, {})).toEqual([]);
    expect(chatRow(tools.obj_update, { objective: "main:two" })).toEqual([]);
    expect(chatRow(tools.obj_update, { write: {} })).toEqual([
      " Obj    … Update",
    ]);
    const details = { summary: "Spec · R3, R4 added · G1 changed" };
    expect(
      chatRow(tools.obj_update, { write: { title: "T" } }, { details }),
    ).toEqual([` Obj      ${details.summary}`]);
  });

  it("says a failure in its first sentence, and the whole error only when expanded", () => {
    const text =
      'Nothing was saved: requirements changed since you read it. Read again with obj_update {read: "objective"}, apply your change.\nThen write.';
    const failed = { text, isError: true };
    for (const args of [{ write: {} }, { read: "objective" }])
      expect(chatRow(tools.obj_update, args, failed)).toEqual([
        " Obj    ✕ Update failed · Nothing was saved: requirements",
        "          changed since you read it",
      ]);
    // What the model is to do about it is not for the user, opened neither.
    expect(chatRow(tools.obj_update, {}, failed, { expanded: true })).toEqual([
      " Obj    ✕ Update failed",
      "          Nothing was saved: requirements changed since you",
      "          read it.",
    ]);
    const long = "Not possible: P1 is built. P2 is not.\nChoose another.";
    const open = chatRow(
      tools.obj_update,
      {},
      { text: long, isError: true },
      { expanded: true },
    );
    expect(open[0]).toBe(" Obj    ✕ Update failed");
    expect(
      open
        .slice(1)
        .map((line) => line.trim())
        .join(" "),
    ).toBe(long.replace("\n", " "));
    expect(
      chatRow(tools.obj_context, {}, { text: "No objective", isError: true }),
    ).toEqual([" Obj    ✕ Context failed · No objective"]);
    expect(chatRow(tools.obj_settle, {}, { text: " ", isError: true })).toEqual(
      [" Obj    ✕ Settle failed"],
    );
    // What the user acts through says all of its first line.
    expect(
      chatRow(tools.obj_start, {}, failed)
        .map((line) => line.trim())
        .join(" "),
    ).toBe(
      "Obj    ✕ Start failed · Nothing was saved: requirements changed since you read it.",
    );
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
      " Obj    ✕ Look failed · No objective nope",
    ]);
    // What acts keeps its row.
    expect(chatRow(hubPresentation("hub_send"), {})).toEqual([
      " Obj    … Message",
    ]);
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
    expect(chatRow(resolver?.("hub_start", none), {})).toEqual([
      " Obj    … Start",
    ]);
    // What a chat from before the reply's tool was renamed has of it.
    expect(
      chatRow(resolver?.("orca_doctor", none), { reply: "decline" }),
    ).toEqual([" Orca   … Doctor"]);
    // Another tool, and one that is registered, are left alone.
    expect(resolver?.("bash", none)).toBeUndefined();
    const own = {};
    expect(resolver?.("hub_look", () => own)).toBe(own);
  });
});

describe("objective calls in a row", () => {
  const { tools } = objectiveRenderers();
  it("share a row where they write the objective, and only there", () => {
    for (const name of ["obj_decide", "obj_update"])
      expect(tools[name]?.grouped?.kind).toBe("objective writes");
    expect(tools.obj_update?.grouped?.counts({ read: "objective" })).toBe(
      false,
    );
    expect(tools.obj_update?.grouped?.counts({ write: {} })).toBe(true);
    expect(tools.obj_investigate?.grouped).toBeUndefined();
  });

  it("share it over a call between them that draws nothing, which leaves no row", async () => {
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
    const at = quiet.indexOf("Obj      Spec · R1 added · G1 changed");
    expect(quiet.slice(at - 1, at + 3)).toEqual([
      "",
      "Obj      Spec · R1 added · G1 changed",
      "",
      "Done",
    ]);
    expect(quiet.filter((row) => row.startsWith("Obj"))).toHaveLength(1);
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
    ).toContain("Obj      Build started · P1");
    const failed = await shown([first], true);
    const line = failed.indexOf(
      "Obj    ✕ Update failed · Objective two is archived",
    );
    // Rows of the log, which touch.
    expect(failed.slice(line - 1, line + 3)).toEqual([
      "Obj      Spec · R1 added",
      "Obj    ✕ Update failed · Objective two is archived",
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
        .filter((line) => line.startsWith("Obj"));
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
    expect(rows()).toEqual(["Obj      D2 decided · Keep the old flag"]);
    session.reply("Then the others.");
    wrote("c2", "obj_decide", "D3 decided · No");
    wrote("c3", "obj_update", "Spec · R4 added · G1 changed");
    wrote("c4", "obj_decide", "D6 open · Which port?");
    wrote("c5", "obj_decide", "D4 decided · Yes");
    wrote("c6", "obj_update", "Spec · R5 added · title changed");
    wrote("c7", "obj_decide", "", true);
    expect(rows()).toEqual([
      "Obj      D2, D3, D4 decided · D6 open · 1 failed · R4, R5 added · G1 changed · title changed",
    ]);
    // The next reply has its own row; one that failed alone says why.
    session.user("And");
    wrote("c8", "obj_decide", "", true);
    expect(rows()).toEqual([
      "Obj      D2, D3, D4 decided · D6 open · 1 failed · R4, R5 added · G1 changed · title changed",
      "Obj    ✕ Decision failed · Refused",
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
    let running = true;
    const groups: CallGroups = {
      of: (id) => replies.of(id, running),
      drawn: (id, row) => {
        replies.expand(id, row.expanded);
        replies.call(id);
      },
      noted: (id, details) => {
        replies.came(id);
        replies.note(id, (details as { summary: string }).summary);
      },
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
    const first = made("1", "D1 decided · Yes", "Obj    … Decision");
    expect(first.drawn()).toEqual(["", "Obj      D1 decided · Yes"]);
    // While the next one runs, the row says what the reply wrote so far.
    const second = made("2", "D2 open · Which?", "Obj    … D1 decided · Yes");
    expect(first.drawn()).toEqual([]);
    running = false;
    expect(second.drawn()).toEqual(["", "Obj      D1 decided · D2 open"]);
    // A click on the row opens them all.
    second.component.setExpanded(true);
    expect(first.drawn().join("\n")).toContain("D1 decided · Yes");
    expect(second.drawn().join("\n")).toContain("D2 open · Which?");
    // Without anybody who groups them, each is a row.
    expect(
      chatRow(
        objectivePresentation("obj_decide"),
        {},
        { details: { summary: "D1 decided · Yes" } },
      ),
    ).toEqual([" Obj      D1 decided · Yes"]);
  });
});
