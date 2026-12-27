import {
  createBashToolDefinition,
  type ExtensionAPI,
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import files from "../../../src/core/files/index.ts";
import { callRenderers } from "../../../src/core/shell/call.ts";
import shell from "../../../src/core/shell/index.ts";
import { plain } from "../conversation/fixture.ts";
import { resumed } from "./resumed.ts";

beforeAll(() => initTheme("dark"));

const run = (name: string, command: string, error?: boolean) => ({
  name,
  args: { command },
  ...(error === undefined ? {} : { error }),
});

it("keeps a failed command apart from a shell that another extension draws", () => {
  const theirs = {
    ...createBashToolDefinition("/r"),
    renderCall: () => new Text("theirs", 0, 0),
  };
  const shown = resumed(
    shell,
    [[run("bash", "bun test", true), run("powershell", "ls", false)]],
    { powershell: theirs },
  ).screen();
  expect(shown.join("\n")).toMatch(/Shell {2}✕ bun test/);
  expect(shown.join("\n")).toContain("theirs");
});

/** The extension that follows every call, and one that draws some. */
const both = (pi: ExtensionAPI) => {
  shell(pi);
  files(pi);
};
const find = (error?: boolean) => ({
  name: "find",
  args: { pattern: "*.ts" },
  ...(error === undefined ? {} : { error }),
});

it("says of a call that is a row of its own that its session ended before it", () => {
  expect(resumed(both, [[find()]]).screen()).toEqual([
    "",
    " Find   ! *.ts in . · without a result",
  ]);
  expect(resumed(both, [[find(false)]]).screen()).toEqual([
    "",
    " Find     *.ts in .",
  ]);
});

it("goes on saying so while the model works on another reply", () => {
  const chat = resumed(both, [[find()]]);
  const lost = chat.screen();
  chat.ask();
  chat.tell("agent_start");
  expect(chat.screen(60)).toEqual(lost);
  // A call of the run that goes on is none of those.
  chat.reply([find()]);
  chat.tell("tool_execution_start", { toolCallId: chat.last() });
  expect(chat.screen()).toEqual([...lost, "", " Find   … *.ts in ."]);
  chat.tell("agent_end");
  expect(chat.screen()).toEqual([...lost, ...lost]);
});

it("opens and closes such a call by a click, until all rows are", () => {
  const row = (id: string) => {
    const lost = callRenderers({
      tool: "x",
      source: { name: "Agent", color: "accent" },
      one: () => ({ text: "Review" }),
      call: () => new Text("Read the notes", 0, 0),
    });
    return new ToolExecutionComponent(
      "x",
      id,
      {},
      {},
      lost as never,
      { requestRender: () => {} } as never,
      "/r",
    );
  };
  const chat = resumed(both, [[find()]]);
  const component = row(chat.last());
  const drawn = () => plain(component.render(80)).map((line) => line.trimEnd());
  const closed = ["", " Agent  ! Review · without a result"];
  const open = [...closed, "          Read the notes"];
  expect(drawn()).toEqual(closed);
  const click = () =>
    component.handleMouse({
      ...{ type: "click", button: "left", x: 12, y: 1, width: 80, height: 9 },
    } as never);
  click();
  expect(drawn()).toEqual(open);
  click();
  expect(drawn()).toEqual(closed);
  click();
  component.setExpanded(true);
  expect(drawn()).toEqual(open);
  component.setExpanded(false);
  expect(drawn()).toEqual(closed);
});
