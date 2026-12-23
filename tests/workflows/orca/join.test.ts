import {
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { createConversationView } from "../../../src/core/conversation/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
import { toolPresentation } from "../../../src/workflows/orca/renderers.ts";
import {
  FakeSession,
  follow,
  plain,
  theme,
} from "../../core/conversation/fixture.ts";

beforeAll(() => initTheme("dark"));

describe("an objective or hub tool's row", () => {
  /** What the row says between its paddings. */
  const row = (text: string, isError = false, isPartial = false) => {
    const component = new ToolExecutionComponent(
      "hub_look",
      "1",
      {},
      {},
      toolPresentation("Look") as never,
      { requestRender: () => {} } as never,
      "/r",
    );
    component.updateResult(
      { content: [{ type: "text", text }], isError },
      isPartial,
    );
    return plain(component.render(60))
      .map((line) => line.trim())
      .slice(2, -1);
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
    // From each row of the second call, which is about to join the first.
    for (const down of [0, 1, 2, 3, 4, 5]) {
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
      expect(at).toBe(7 - down);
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
});
