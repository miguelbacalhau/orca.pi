import {
  createBashToolDefinition,
  initTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { shellRenderers } from "../../../src/core/shell/api.ts";
import { plain, theme as plainTheme } from "../conversation/fixture.ts";

const theme = Object.assign(Object.create(plainTheme), {
  style: (text: string) => text,
  inverse: (text: string) => text,
}) as Theme;

beforeAll(() => initTheme("dark"));

function rows(
  command: string,
  { expanded = false, isError = false, width = 40 } = {},
) {
  const shell = shellRenderers(createBashToolDefinition("/r"));
  const args = { command };
  const context = {
    args,
    state: {},
    cwd: "/r",
    expanded,
    isError,
    isPartial: false,
    executionStarted: true,
    showImages: false,
    invalidate: () => {},
  } as never;
  return [
    ...(shell.renderCall?.(args, theme, context).render(width) ?? []),
    ...(shell
      .renderResult?.(
        {
          content: [{ type: "text", text: "the output" }],
          details: undefined,
        },
        { expanded, isPartial: false },
        theme,
        context,
      )
      .render(width) ?? []),
  ];
}
const text = (...args: Parameters<typeof rows>) =>
  plain(rows(...args)).map((row) => row.trimEnd());

describe("the model's shell calls", () => {
  it("draw as the chip and the command alone", () => {
    expect(text("ls -la")).toEqual([" SHELL  ls -la"]);
  });

  it("stay on one row, saying how much more there is", () => {
    expect(text("cat <<E\n\tone\nE")).toEqual([" SHELL  cat <<E +2 lines"]);
    const [row = "", ...rest] = text(`echo ${"x".repeat(200)}`);
    expect(rest).toEqual([]);
    expect(row).toMatch(/^ SHELL {2}echo x+…$/);
    for (const width of [1, 5, 12, 20, 80])
      for (const drawn of rows(`echo ${"漢".repeat(90)}\nb`, { width }))
        expect(visibleWidth(drawn)).toBeLessThanOrEqual(width);
  });

  it("mark a failure without its output", () => {
    expect(text("false", { isError: true })).toEqual([" SHELL  ✕ false"]);
  });

  it("show the whole command and the output when expanded", () => {
    const shown = text("cat <<E\none\nE", { expanded: true }).join("\n");
    expect(shown).toContain(" SHELL  cat <<E\n        one\n        E");
    expect(shown).toContain("the output");
  });

  it("let no control sequence through", () => {
    const drawn = rows("echo \x1b[2J\x07hi").join("");
    for (const sequence of ["\x1b[2J", "\x07"])
      expect(drawn).not.toContain(sequence);
  });

  it("ask the tool's own renderers while collapsed, which end its timer", () => {
    const renderResult = vi.fn();
    const shell = shellRenderers({ renderResult });
    const options = { expanded: false, isPartial: false };
    shell.renderResult({}, options, theme, { lastComponent: {} });
    expect(renderResult).toHaveBeenCalledWith({}, options, theme, {
      lastComponent: undefined,
    });
  });
});
