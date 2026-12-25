import {
  createBashToolDefinition,
  initTheme,
  type Theme,
  type ToolDefinition,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ChipLines, chip } from "../../../src/core/notice/api.ts";
import {
  type CallGroup,
  type CallGroups,
  ReplyCalls,
  shellRenderers,
} from "../../../src/core/shell/api.ts";
import { ONE_DARK } from "../../../src/core/theme/api.ts";
import { plain, theme as plainTheme } from "../conversation/fixture.ts";

const theme = Object.assign(Object.create(plainTheme), {
  style: (text: string) => text,
  inverse: (text: string) => text,
}) as Theme;

beforeAll(() => initTheme("dark"));

function rows(
  command: string,
  {
    expanded = false,
    isError = false,
    width = 40,
    group = undefined as Partial<CallGroup> | undefined,
  } = {},
) {
  const groups: CallGroups | undefined = group && {
    of: () => ({
      count: 1,
      failed: 0,
      last: true,
      working: false,
      open: false,
      ...group,
    }),
  };
  const shell = shellRenderers(createBashToolDefinition("/r"), groups);
  const args = { command };
  const context = {
    args,
    toolCallId: "c1",
    state: {},
    cwd: "/r",
    expanded,
    isError,
    isPartial: false,
    executionStarted: true,
    showImages: false,
    outputPad: 1,
    invalidate: () => {},
  } as never;
  // Both parts are made before either is drawn, as Pi makes them.
  const call = shell.renderCall?.(args, theme, context);
  const result = shell.renderResult?.(
    { content: [{ type: "text", text: "the output" }], details: undefined },
    { expanded, isPartial: false },
    theme,
    context,
  );
  return [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])];
}
const text = (...args: Parameters<typeof rows>) =>
  plain(rows(...args)).map((row) => row.trimEnd());

describe("the model's shell calls", () => {
  it("draw as the chip and the command alone", () => {
    expect(text("ls -la")).toEqual(["  SHELL  ls -la"]);
  });

  it("stay on one row, saying how much more there is", () => {
    expect(text("cat <<E\n\tone\nE")).toEqual(["  SHELL  cat <<E +2 lines"]);
    const [row = "", ...rest] = text(`echo ${"x".repeat(200)}`);
    expect(rest).toEqual([]);
    expect(row).toMatch(/^ {2}SHELL {2}echo x+…$/);
    for (const group of [
      undefined,
      { count: 12, working: true },
      { count: 12, failed: 3 },
    ])
      for (const width of [1, 2, 5, 12, 20, 80])
        for (const drawn of rows(`echo ${"漢".repeat(90)}\nb`, {
          width,
          group,
        }))
          expect(visibleWidth(drawn)).toBeLessThanOrEqual(width);
  });

  it("mark a failure without its output", () => {
    expect(text("false", { isError: true })).toEqual(["  SHELL  ✕ false"]);
  });

  it("show the whole command and the output when expanded, in a box", () => {
    const shown = text("cat <<E\none\nE", { expanded: true });
    expect(shown).toEqual([
      "",
      "  SHELL  cat <<E",
      "         one",
      "         E",
      "",
      " the output",
      "",
      " Took 0.0s",
      "",
    ]);
    // A call without a result closes its own box.
    const shell = shellRenderers(createBashToolDefinition("/r"));
    const context = { state: {}, expanded: true, outputPad: 1 } as never;
    expect(
      plain(
        shell.renderCall?.({ command: "ls" }, theme, context).render(40) ?? [],
      ),
    ).toEqual(["", "  SHELL  ls", ""]);
  });

  it("let no control sequence through", () => {
    const drawn = rows("echo \x1b[2J\x07hi").join("");
    for (const sequence of ["\x1b[2J", "\x07"])
      expect(drawn).not.toContain(sequence);
  });

  it("ask the tool's own renderers while collapsed, which end its timer", () => {
    const renderCall = vi.fn();
    const renderResult = vi.fn();
    const shell = shellRenderers({ renderCall, renderResult });
    const options = { expanded: false, isPartial: false };
    shell.renderCall?.({}, theme, { lastComponent: {} });
    shell.renderResult?.({}, options, theme, { lastComponent: {} });
    expect(renderCall).toHaveBeenCalledWith({}, theme, {
      lastComponent: undefined,
    });
    // The whole output is the only one ever shown.
    expect(renderResult).toHaveBeenCalledWith(
      {},
      { expanded: true, isPartial: false },
      theme,
      { expanded: true, lastComponent: undefined },
    );
  });
});

describe("the shell calls of one reply", () => {
  it("are one row: a count and the command while it goes on, a dim count after", () => {
    const working = { count: 7, working: true };
    expect(text("git status", { group: working })).toEqual([
      "  SHELL  7 · git status",
    ]);
    expect(text("a\nb", { group: working })).toEqual([
      "  SHELL  7 · a +1 line",
    ]);
    expect(text("git status", { group: { count: 7 } })).toEqual([
      "  SHELL  7 commands",
    ]);
    // Failures are only counted, the last command's own too.
    expect(
      text("false", { isError: true, group: { count: 7, failed: 2 } }),
    ).toEqual(["  SHELL  7 commands · 2 failed"]);
    expect(
      text("false", { isError: true, group: { count: 7, working: true } }),
    ).toEqual(["  SHELL  7 · false"]);
  });

  it("show the command itself when it is the only one", () => {
    for (const working of [true, false])
      expect(text("ls", { group: { count: 1, working } })).toEqual([
        "  SHELL  ls",
      ]);
    expect(
      text("false", { isError: true, group: { count: 1, failed: 1 } }),
    ).toEqual(["  SHELL  ✕ false"]);
  });

  it("draw nothing but for the last, until one of them is opened", () => {
    expect(rows("ls", { group: { count: 3, last: false } })).toEqual([]);
    const opened = text("ls", { group: { count: 3, last: false, open: true } });
    expect(opened.slice(0, 4)).toEqual(["", "  SHELL  ls", "", " the output"]);
    expect(text("ls", { group: { count: 3, open: true } })).toEqual(opened);
  });
});

describe("a call that was never made after all", () => {
  it("draws nothing in the row the chat still holds for it", () => {
    const component = new ToolExecutionComponent(
      "bash",
      "gone",
      { command: "ls" },
      {},
      shellRenderers(createBashToolDefinition("/r"), {
        of: () => undefined,
        dropped: (id) => id === "gone",
      }) as never,
      { requestRender: () => {} } as never,
      "/r",
    );
    expect(component.render(60)).toEqual([]);
    component.setExpanded(true);
    expect(component.render(60)).toEqual([]);
  });
});

describe("another extension's shell rows", () => {
  it("still get the clicks on what they drew, once the call is open", () => {
    const clicks: number[] = [];
    const component = new ToolExecutionComponent(
      "bash",
      "1",
      { command: "ls" },
      {},
      shellRenderers({
        ...createBashToolDefinition("/r"),
        renderResult: () => ({
          render: () => [`clicked ${clicks.length}`],
          invalidate() {},
          handleMouse: (event: { y: number }) => {
            clicks.push(event.y);
            return { handled: true };
          },
        }),
      } as never) as never,
      { requestRender: () => {} } as never,
      "/r",
    );
    component.updateResult({
      content: [{ type: "text", text: "out" }],
      isError: false,
    });
    component.setExpanded(true);
    const rows = () => plain(component.render(60)).map((row) => row.trim());
    const at = rows().indexOf("clicked 0");
    expect(at).toBeGreaterThan(0);
    component.handleMouse({
      type: "click",
      button: "left",
      x: 3,
      y: at,
      screenX: 3,
      screenY: at,
      width: 60,
      height: 9,
      shift: false,
      alt: false,
      ctrl: false,
    });
    expect(clicks).toHaveLength(1);
    // What it draws since is shown.
    expect(rows()).toContain("clicked 1");
  });
});

describe("a reply's shell rows in Pi's chat", () => {
  /** Rows of Pi's own, sharing who groups them. */
  function chat() {
    const replies = new ReplyCalls();
    let running = true;
    const groups: CallGroups = {
      of: (id) => replies.of(id, running),
      drawn: (id, row) => {
        replies.expand(id, row.expanded);
        if (row.waiting) replies.call(id);
      },
    };
    const made: ToolExecutionComponent[] = [];
    const run = (id: string, command: string, isError = false) => {
      const component = new ToolExecutionComponent(
        "bash",
        id,
        { command },
        {},
        shellRenderers(createBashToolDefinition("/r"), groups) as never,
        { requestRender: () => {} } as never,
        "/r",
      );
      made.push(component);
      component.updateResult({
        content: [{ type: "text", text: `out of ${command}` }],
        isError,
      });
      if (isError) replies.fail(id);
      return component;
    };
    return {
      replies,
      run,
      made,
      end: () => {
        running = false;
      },
      screen: () =>
        made.flatMap((component) =>
          plain(component.render(60)).map((row) => row.trimEnd()),
        ),
    };
  }

  it("take one line and the empty row before it, whatever ran", () => {
    const c = chat();
    c.run("c1", "git status");
    expect(c.screen()).toEqual(["", "  SHELL  git status"]);
    c.run("c2", "false", true);
    c.run("c3", "git log");
    expect(c.screen()).toEqual(["", "  SHELL  3 · git log"]);
    c.end();
    expect(c.screen()).toEqual(["", "  SHELL  3 commands · 1 failed"]);
    // The next reply's are a row of their own.
    c.replies.part();
    c.run("c4", "ls");
    expect(c.screen()).toEqual([
      "",
      "  SHELL  3 commands · 1 failed",
      "",
      "  SHELL  ls",
    ]);
  });

  it("open all of a reply's by a click on its one row, each in its place", () => {
    const c = chat();
    c.run("c1", "git status");
    c.run("c2", "git log");
    c.replies.part();
    const other = c.run("c3", "ls");
    c.end();
    const [, last] = c.made;
    const closed = c.screen();
    // The row is the second line of what the last call draws.
    last?.handleMouse?.({
      type: "click",
      button: "left",
      x: 3,
      y: 1,
      width: 60,
      height: 2,
    } as never);
    expect(c.screen()).toEqual([
      "",
      "",
      "  SHELL  git status",
      "",
      " out of git status",
      "",
      "",
      "",
      "  SHELL  git log",
      "",
      " out of git log",
      "",
      "",
      "  SHELL  ls",
    ]);
    last?.setExpanded(false);
    expect(c.screen()).toEqual(closed);
    // `ctrl+o` opens every row, of every reply.
    for (const component of c.made) component.setExpanded(true);
    expect(c.screen().join("\n")).toContain("out of ls");
    expect(other.render(60).length).toBeGreaterThan(2);
  });

  it("lay an opened command's output out once, not once a frame", () => {
    const output = {
      render: vi.fn((_width: number) => ["line"]),
      invalidate: () => {},
    };
    const shell = shellRenderers({
      renderCall: (..._args: unknown[]) => output,
      renderResult: (..._args: unknown[]) => output,
    });
    const context = { state: {}, expanded: true, outputPad: 1 };
    const call = shell.renderCall?.({ command: "ls" }, theme, context);
    const result = shell.renderResult?.({}, { expanded: true }, theme, context);
    for (let frame = 0; frame < 5; frame++) {
      call?.render(60);
      expect(plain(result?.render(60) ?? [])).toEqual([" line", ""]);
    }
    // The call's own drawing of the tool is dropped: only the output asks.
    expect(output.render).toHaveBeenCalledTimes(1);
    result?.render(40);
    result?.invalidate?.();
    result?.render(40);
    expect(output.render).toHaveBeenCalledTimes(3);
  });

  it("are, opened, the box Pi puts around the same renderers", () => {
    const states = (definition: unknown) =>
      [undefined, true, false].flatMap((partial) =>
        [false, true].flatMap((isError) => {
          const component = new ToolExecutionComponent(
            "bash",
            "1",
            { command: "cat <<E\none\nE", timeout: 5 },
            {},
            definition as never,
            { requestRender: () => {} } as never,
            "/r",
          );
          component.setExpanded(true);
          if (partial !== undefined)
            component.updateResult(
              { content: [{ type: "text", text: "Two\nlines" }], isError },
              partial,
            );
          const drawn = [component.render(60), component.render(9)];
          // Ends the timer of a row that still runs.
          component.updateResult({ content: [], isError: true });
          return drawn;
        }),
      );
    const base = createBashToolDefinition("/r");
    // The same title and result in Pi's own shell.
    const boxed: Pick<ToolDefinition, "renderCall" | "renderResult"> = {
      renderCall: (_args, theme, context) =>
        new ChipLines(
          `${chip(theme, { name: "shell", color: { hue: ONE_DARK.yellow, fallback: "warning" } })} ${context.isError ? `${theme.fg("error", "✕")} ` : ""}`,
          theme.fg("toolTitle", "cat <<E") + theme.fg("muted", " (timeout 5s)"),
          ["one", "E"].map((line) => theme.fg("toolTitle", line)),
        ),
      renderResult: (result, options, theme, context) =>
        base.renderResult?.(result as never, options, theme, {
          ...context,
          lastComponent: undefined,
        } as never) as never,
    };
    expect(states(shellRenderers(base))).toEqual(states(boxed));
  });
});
