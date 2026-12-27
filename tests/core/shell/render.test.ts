import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  initTheme,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type CallGroup,
  type CallGroups,
  lostResult,
  ReplyCalls,
  shellRenderers,
} from "../../../src/core/shell/api.ts";
import shellExtension from "../../../src/core/shell/index.ts";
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
    isPartial = false,
    width = 40,
    group = undefined as Partial<CallGroup> | undefined,
    output = "the output",
    durationMs = undefined as number | undefined,
    timeout = undefined as number | undefined,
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
  const shell = shellRenderers("bash", createBashToolDefinition("/r"), groups);
  const args = { command, ...(timeout ? { timeout } : {}) };
  const context = {
    args,
    toolCallId: "c1",
    state: {},
    cwd: "/r",
    expanded,
    isError,
    isPartial,
    durationMs,
    executionStarted: durationMs !== undefined,
    showImages: false,
    outputPad: 1,
    invalidate: () => {},
  } as never;
  // Both parts are made before either is drawn, as Pi makes them.
  const call = shell.renderCall?.(args, theme, context);
  const result = shell.renderResult?.(
    { content: [{ type: "text", text: output }], details: undefined },
    { expanded, isPartial },
    theme,
    context,
  );
  return [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])];
}
const text = (...args: Parameters<typeof rows>) =>
  plain(rows(...args)).map((row) => row.trimEnd());

describe("the model's shell calls", () => {
  it("draw as the label and the command alone", () => {
    expect(text("ls -la")).toEqual([" Shell    ls -la"]);
  });

  it("stay on one row, saying how much more there is", () => {
    expect(text("cat <<E\n\tone\nE", { width: 60 })).toEqual([
      " Shell    cat <<E · 2 more lines",
    ]);
    // Cut between two words, and only a first one inside.
    expect(text("git log --oneline --all --graph", { width: 32 })).toEqual([
      " Shell    git log --oneline…",
    ]);
    const [row = "", ...rest] = text(`echo-${"x".repeat(200)}`);
    expect(rest).toEqual([]);
    expect(row).toMatch(/^ Shell {4}echo-x+…$/);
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

  it("say of a failure how it ended, without its output", () => {
    const failed = (output: string) =>
      text("false", { isError: true, output, width: 100 });
    expect(failed("no\n\nCommand exited with code 1")).toEqual([
      " Shell  ✕ false · exit 1",
    ]);
    expect(failed("Command exited with code 127")).toEqual([
      " Shell  ✕ false · exit 127",
    ]);
    expect(
      failed(
        "x\n\nCommand timed out after 5 seconds. The shell exited with code 0 after 1 seconds, but background processes it started kept writing output until the timeout.",
      ),
    ).toEqual([
      " Shell  ✕ false · exit 0 after 1 s, but what it started ran on until the timeout of 5 s",
    ]);
    // What a command prints is its own, be it Pi's very words.
    for (const said of [
      'Tool call "bash" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.\nFAIL: saved file differs',
      'Tool call "write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
      'Validation failed for tool "bash":\n  - command: missing\n\nReceived arguments:\n{}',
    ]) {
      const output = `${said}\n\nCommand exited with code 1`;
      expect(failed(output)).toEqual([" Shell  ✕ false · exit 1"]);
      const opened = text("false", {
        isError: true,
        output,
        expanded: true,
        width: 200,
      });
      for (const line of said.split("\n"))
        expect(opened.map((row) => row.trim())).toContain(line.trim());
    }
    // Nor in a log, which cut the rest of it.
    expect(
      failed(
        `Validation failed for tool "bash":\n  - command: missing\n\nReceived arguments:\n{}\nFAIL: saved file differs\n${"more\n".repeat(9)}… [truncated, 40 KB total]`,
      ),
    ).toEqual([" Shell  ✕ false"]);
    // Nor is what names another tool, though nothing says how it ended.
    expect(
      failed(
        'Tool call "write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
      ),
    ).toEqual([" Shell  ✕ false"]);
    // It never ran, so it has no end, and nothing to open for why.
    expect(
      failed(
        'Tool call "bash" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
      ),
    ).toEqual([
      " Shell  ✕ false · Not run: the model's reply reached its length limit",
    ]);
    expect(failed("x\n\nCommand timed out after 5 seconds")).toEqual([
      " Shell  ✕ false · timed out after 5 s",
    ]);
    expect(failed("Command aborted")).toEqual([" Shell  ✕ false · stopped"]);
    expect(failed("who knows")).toEqual([" Shell  ✕ false"]);
    // It is wrapped, so a script on one line is not all of it.
    const long = text(`node -e ${"word ".repeat(400)}`, {
      isError: true,
      width: 60,
    });
    expect(long.length).toBeLessThan(8);
    expect(long.at(-1)).toMatch(/word…$/);
  });

  it("say that they run until they are over", () => {
    expect(text("sleep 9", { isPartial: true })).toEqual([" Shell  … sleep 9"]);
  });

  it("show the whole command and the output when expanded, hung under it without a box", () => {
    const opened = { expanded: true, output: "  the output\n\nmore" };
    expect(text("cat <<E\none\nE", opened)).toEqual([
      " Shell    cat <<E",
      "          one",
      "          E",
      "          the output",
      "",
      "          more",
    ]);
    // The end is with the command, not said again.
    expect(
      text("x", {
        ...opened,
        isError: true,
        output: "why\n\nCommand exited with code 2",
        durationMs: 4200,
        timeout: 9,
        width: 80,
      }),
    ).toEqual([" Shell  ✕ x · exit 2 · 4.2s · timeout 9s", "          why"]);
    // Without a result it is the command alone.
    const shell = shellRenderers("bash", createBashToolDefinition("/r"));
    const context = { state: {}, expanded: true, outputPad: 1 } as never;
    expect(
      plain(
        shell.renderCall?.({ command: "ls" }, theme, context).render(40) ?? [],
      ),
    ).toEqual([" Shell    ls"]);
  });

  it("keep what Pi says of an output that it cut", () => {
    const shell = shellRenderers("bash", createBashToolDefinition("/r"));
    const context = {
      args: { command: "seq 9" },
      state: {},
      expanded: true,
      outputPad: 1,
    } as never;
    const result = shell.renderResult?.(
      {
        content: [{ type: "text", text: "9" }],
        details: {
          truncation: {
            truncated: true,
            truncatedBy: "lines",
            outputLines: 1,
            totalLines: 9,
          },
          fullOutputPath: "/tmp/out.log",
        } as never,
      },
      { expanded: true, isPartial: false },
      theme,
      context,
    );
    expect(plain(result?.render(90) ?? []).join("\n")).toContain(
      "[Full output: /tmp/out.log. Truncated: showing 1 of 9 lines]",
    );
  });

  it("let no control sequence through", () => {
    const drawn = rows("echo \x1b[2J\x07hi").join("");
    for (const sequence of ["\x1b[2J", "\x07"])
      expect(drawn).not.toContain(sequence);
  });

  it("ask the tool's own renderers while collapsed, which end its timer", () => {
    const renderCall = vi.fn();
    const renderResult = vi.fn();
    const shell = shellRenderers("bash", { renderCall, renderResult });
    const options = { expanded: false, isPartial: false };
    const state = {};
    shell.renderCall?.({}, theme, { state, lastComponent: {} });
    shell.renderResult?.({}, options, theme, { state, lastComponent: {} });
    expect(renderCall).toHaveBeenCalledWith({}, theme, {
      state,
      lastComponent: undefined,
    });
    // With the row's own state, where the timer is, and nothing to lay out.
    expect(renderResult).toHaveBeenCalledExactlyOnceWith(
      { content: [], details: undefined },
      { expanded: true, isPartial: false },
      theme,
      { state, expanded: true, lastComponent: undefined },
    );
    expect(renderResult.mock.calls[0]?.[3].state).toBe(state);
  });
});

describe("a call that its session ended before", () => {
  it("stops the clock that has it drawn each second", () => {
    vi.useFakeTimers();
    try {
      for (const output of ["", "building"]) {
        const component = new ToolExecutionComponent(
          "bash",
          "1",
          { command: "make" },
          {},
          shellRenderers("bash", createBashToolDefinition("/r")) as never,
          { requestRender: () => {} } as never,
          "/r",
        );
        const had = { content: [{ type: "text", text: output }] };
        component.markExecutionStarted();
        component.updateResult({ ...had, isError: false }, true);
        expect(vi.getTimerCount()).toBe(1);
        component.updateResult(
          lostResult(output ? had : undefined, {
            type: "text",
            text: "[interrupted]",
          }) as never,
        );
        expect(vi.getTimerCount()).toBe(0);
        expect(plain(component.render(60)).map((row) => row.trimEnd())).toEqual(
          ["", " Shell  ! make · without a result"],
        );
        component.setExpanded(true);
        const opened = plain(component.render(60)).join("\n");
        expect(opened.includes("building")).toBe(output !== "");
        expect(opened).not.toContain("interrupted");
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the shell calls of one reply", () => {
  it("are one row: a count and the command while it goes on, a count after", () => {
    const working = { count: 7, working: true };
    expect(text("git status", { group: working, width: 60 })).toEqual([
      " Shell  … 7 commands so far · git status",
    ]);
    expect(text("git status", { group: { count: 7 } })).toEqual([
      " Shell    7 commands",
    ]);
    // Failures are only counted, the last command's own too: one that a
    // probe expects is routine.
    expect(
      text("false", { isError: true, group: { count: 7, failed: 2 } }),
    ).toEqual([" Shell    7 commands · 2 failed"]);
    expect(
      text("false", {
        isError: true,
        group: { count: 7, working: true },
        width: 60,
      }),
    ).toEqual([" Shell  … 7 commands so far · false"]);
  });

  it("show the command itself when it is the only one", () => {
    for (const working of [true, false])
      expect(text("ls", { group: { count: 1, working } })).toEqual([
        " Shell    ls",
      ]);
    expect(
      text("false", { isError: true, group: { count: 1, failed: 1 } }),
    ).toEqual([" Shell  ✕ false"]);
  });

  it("draw nothing but for the last, until one of them is opened", () => {
    expect(rows("ls", { group: { count: 3, last: false } })).toEqual([]);
    const opened = text("ls", { group: { count: 3, last: false, open: true } });
    expect(opened).toEqual([" Shell    ls", "          the output"]);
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
      shellRenderers("bash", createBashToolDefinition("/r"), {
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
  it("stay as it draws them, and Pi's own do not", () => {
    let register: ToolRenderer | undefined;
    type ToolRenderer = (name: string, next: () => unknown) => unknown;
    const pi = {
      on: () => {},
      registerToolRenderer: (one: ToolRenderer) => {
        register = one;
      },
    };
    shellExtension(pi as never);
    const pis = createBashToolDefinition("/r");
    const remote = {
      ...pis,
      renderShell: "self",
      renderCall: () => new Text("Remote production: ls"),
    };
    expect(register?.("bash", () => remote)).toBe(remote);
    expect(register?.("bash", () => undefined)).toBeUndefined();
    expect(register?.("deploy", () => pis)).toBe(pis);
    expect(register?.("bash", () => pis)).not.toBe(pis);
    // Whatever else it changes, as where a command runs.
    const elsewhere = { ...pis, execute: async () => ({ content: [] }) };
    expect(register?.("bash", () => elsewhere)).toMatchObject({
      renderShell: "self",
    });
    const windows = createPowerShellToolDefinition("/r");
    expect(register?.("powershell", () => windows)).not.toBe(windows);
  });

  it("still get the clicks on what they drew, once the call is open", () => {
    const clicks: number[] = [];
    const component = new ToolExecutionComponent(
      "bash",
      "1",
      { command: "ls" },
      {},
      shellRenderers("bash", {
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
      x: 12,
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
      toggle: (id) => replies.toggle(id),
    };
    const made: ToolExecutionComponent[] = [];
    const run = (id: string, command: string, isError = false) => {
      const component = new ToolExecutionComponent(
        "bash",
        id,
        { command },
        {},
        shellRenderers("bash", createBashToolDefinition("/r"), groups) as never,
        { requestRender: () => {} } as never,
        "/r",
      );
      made.push(component);
      component.updateResult({
        content: [{ type: "text", text: `out of ${command}` }],
        isError,
      });
      if (isError) replies.fail(id);
      else replies.came(id);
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
    expect(c.screen()).toEqual(["", " Shell    git status"]);
    c.run("c2", "false", true);
    c.run("c3", "git log");
    expect(c.screen()).toEqual(["", " Shell  … 3 commands so far · git log"]);
    c.end();
    expect(c.screen()).toEqual(["", " Shell    3 commands · 1 failed"]);
    // The next reply's are a row of their own.
    c.replies.part();
    c.run("c4", "ls");
    expect(c.screen()).toEqual([
      "",
      " Shell    3 commands · 1 failed",
      "",
      " Shell    ls",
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
      " Shell    git status",
      "          out of git status",
      "",
      " Shell    git log",
      "          out of git log",
      "",
      " Shell    ls",
    ]);
    // A click on any of them closes them all, however it was opened.
    const [first] = c.made;
    const onRow = {
      ...{ type: "click", button: "left", x: 3, y: 1, width: 60, height: 2 },
    } as never;
    first?.handleMouse?.(onRow);
    expect(c.screen()).toEqual(closed);
    last?.handleMouse?.(onRow);
    expect(c.screen()).not.toEqual(closed);
    last?.handleMouse?.(onRow);
    expect(c.screen()).toEqual(closed);
    for (const component of c.made) component.setExpanded(true);
    expect(c.screen()).not.toEqual(closed);
    first?.handleMouse?.(onRow);
    expect(c.screen().slice(0, 2)).toEqual(closed.slice(0, 2));
    for (const component of c.made) component.setExpanded(false);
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
    const shell = shellRenderers("bash", {
      renderCall: (..._args: unknown[]) => output,
      renderResult: (..._args: unknown[]) => output,
    });
    const context = { state: {}, expanded: true, outputPad: 0 };
    const call = shell.renderCall?.({ command: "ls" }, theme, context);
    const result = shell.renderResult?.({}, { expanded: true }, theme, context);
    for (let frame = 0; frame < 5; frame++) {
      call?.render(60);
      expect(plain(result?.render(60) ?? [])).toEqual(["         line"]);
    }
    // The call's own drawing of the tool is dropped: only the output asks,
    // and the call once for how long it took.
    const laidOut = () =>
      output.render.mock.calls.filter(([width]) => width !== 80).length;
    expect(output.render).toHaveBeenCalledTimes(2);
    expect(laidOut()).toBe(1);
    result?.render(40);
    result?.invalidate?.();
    result?.render(40);
    expect(laidOut()).toBe(3);
  });
});
