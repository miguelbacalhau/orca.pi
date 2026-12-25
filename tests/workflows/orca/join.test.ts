import {
  initTheme,
  type ToolDefinition,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { createConversationView } from "../../../src/core/conversation/api.ts";
import { ChipLines, chip } from "../../../src/core/notice/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
import { OBJECTIVE } from "../../../src/workflows/orca/notice.ts";
import {
  hubPresentation,
  registerHubRows,
  toolPresentation,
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
    for (const name of ["obj_decide", "obj_update", "obj_investigate"])
      expect(tools[name]?.join?.([result("One"), result("Two")])).toMatchObject(
        { details: { summary: "One\nTwo", models: ["a/opus"] } },
      );
    expect(tools.obj_context?.join).toBeUndefined();
  });

  it("stay apart when another model made one", () => {
    expect(
      tools.obj_decide?.join?.([result("One"), result("Two", "a/fable")]),
    ).toBeUndefined();
  });

  it("keep a reader in place, under one title and one empty row", async () => {
    // From each row of the second call, which is about to join the first:
    // until its result is there, it is the one line of a call that was cut off.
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
          toolName: "obj_decide",
          ...result(summary),
        });
      session.reply("", ["c1", "obj_decide", {}]);
      decided("c1", "One");
      session.reply("", ["c2", "obj_decide", {}]);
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
      expect(at).toBe(3 - down);
      decided("c2", "Two");
      expect(seen().indexOf("a0")).toBe(at);
      expect(view.following).toBe(false);
      view.toStart();
      expect(seen().slice(2, 7)).toEqual([
        "OBJECTIVE  Decision · opus",
        "",
        "One",
        "Two",
        "",
      ]);
      view.dispose();
    }
  });

  it("join over a call between them that draws nothing, which leaves no row", async () => {
    type Call = [id: string, name: string, args: object, summary: string];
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
      for (const [id, name, args, summary] of calls) {
        session.reply("", [id, name, args]);
        session.message({
          role: "toolResult",
          toolCallId: id,
          toolName: name,
          content: [{ type: "text" as const, text: "{}" }],
          details: { summary },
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
    const at = quiet.indexOf("OBJECTIVE  Update");
    expect(quiet.slice(at, at + 7)).toEqual([
      "OBJECTIVE  Update",
      "",
      "Spec · R1 added",
      "Spec · G1 changed",
      "",
      "",
      "Done",
    ]);
    expect(await shown([])).toEqual(
      await shown([["c0", "obj_interview", {}, "Interview · the whole spec"]]),
    );
    const failed = await shown([first], true);
    const line = failed.indexOf("Update failed · Objective two is archived");
    expect(failed.slice(line - 2, line + 3)).toEqual([
      "",
      "",
      "Update failed · Objective two is archived",
      "",
      "Done",
    ]);
  });
});
