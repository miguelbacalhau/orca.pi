import {
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  type MarkdownTransformer,
  SkillInvocationMessageComponent,
  type Theme,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it } from "vitest";
import { dressPi } from "../../../src/core/chat/api.ts";
import { drewOf } from "../../../src/core/notice/api.ts";
import { realTheme } from "../theme/real.ts";

/** What Pi has these draw, taken before anything of ours. */
const PIS = {
  user: UserMessageComponent.prototype.render,
  bash: BashExecutionComponent.prototype.render,
};

const ui = { requestRender() {} } as unknown as TUI;
const rows = (lines: readonly string[]) =>
  lines.map((line) => stripTerminalSequences(line).trimEnd());
const click = {
  ...{ type: "click", button: "left", x: 12, y: 1 },
  ...{ width: 60, height: 9 },
} as never;

const SIGN = { glyph: "~", color: "accent" } as const;

let theme: Theme;
beforeEach(() => {
  theme = realTheme("dark");
  dressPi(theme, (text) => (text.includes("[note]") ? SIGN : undefined));
});

/** Whether every row of `lines` lies whole on the band of the user's messages. */
function onBand(lines: readonly string[], width: number): void {
  const [band = ""] = theme.bg("userMessageBg", "\0").split("\0");
  for (const line of lines) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 133 is exactly ESC ] 133 ; X BEL.
    const row = line.replace(/\x1b\]133;[ABC]\x07/g, "");
    expect(row.startsWith(band)).toBe(true);
    expect(row.slice(0, -5)).not.toContain("\x1b[49m");
    expect(visibleWidth(row)).toBe(width);
  }
}

describe("a message of the user's in Pi's chat", () => {
  const message = (
    text: string,
    transformers: MarkdownTransformer[] = [],
    pad = 1,
  ) => new UserMessageComponent(text, undefined, pad, transformers);

  it("has its label on its own first line, and hangs whole under it", () => {
    const one = message(
      "# Title\n\nSome words that go on for longer than a row is.\n\n- a\n- b\n\n```ts\nconst x = 1;\n```",
    );
    expect(rows(one.render(40))).toEqual([
      " User     Title",
      "",
      "          Some words that go on for",
      "          longer than a row is.",
      "",
      "          - a",
      "          - b",
      "",
      "          ```ts",
      "            const x = 1;",
      "          ```",
    ]);
    onBand(one.render(40), 40);
    expect(rows(message("Yes", [], 0).render(100))).toEqual(["User     Yes"]);
  });

  it("keeps the shell's marks at the start of a row, where alone they are read", () => {
    const long = message("one\n\ntwo").render(40);
    expect(long[0]?.startsWith("\x1b]133;A\x07")).toBe(true);
    expect(long.at(-1)?.startsWith("\x1b]133;B\x07\x1b]133;C\x07")).toBe(true);
    const [single] = message("one").render(40);
    expect(
      single?.startsWith("\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07"),
    ).toBe(true);
  });

  it("goes through the extensions' transformers, one that throws included", () => {
    const seen: unknown[] = [];
    const drawn = message("Look", [
      () => {
        throw new Error("no");
      },
      (text, context) => {
        seen.push(context.messageType, context.availableWidth);
        return `${text} here`;
      },
    ]).render(40);
    expect(rows(drawn)).toEqual([" User     Look here"]);
    // Told the columns that the text has.
    expect(seen).toEqual(["user", 29]);
  });

  it("says how it was sent in the cell of the mark, whatever it begins with", () => {
    const hide: MarkdownTransformer[] = [(text) => text.replace("[note]", "")];
    const drawn = (text: string, width: number) =>
      message(text, hide).render(width);
    for (const text of [
      "Good. What do others do about it?\n\nAnd you?",
      "- a",
      "2. b",
      "# T",
      "> q",
      "```\nx\n```",
      "a\n---\nb",
      "| a |\n|---|\n| b |",
    ]) {
      // The same rows as without it, but for the one cell.
      const plain = rows(drawn(text, 40));
      expect(plain[0]?.startsWith(" User     ")).toBe(true);
      expect(rows(drawn(`${text}[note]`, 40))).toEqual([
        plain[0]?.replace(" User     ", " User   ~ "),
        ...plain.slice(1),
      ]);
    }
    expect(rows(drawn("[note]", 40))).toEqual([" User   ~"]);
    expect(drawn("Good[note]", 40)[0]).toContain(theme.fg("accent", "~"));
    // It outlasts the label.
    expect(rows(drawn("Good[note]", 12))).toEqual([" ~ Good"]);
    for (let width = 1; width <= 60; width++)
      onBand(drawn("A message with averyveryverylongword[note]", width), width);
  });

  it("keeps an image, which has a row to itself", () => {
    const image = "\x1b]1337;File=inline=1:AAAA\x07";
    const drawn = message("diagram", [() => image]).render(60);
    expect(drawn.join("")).toContain(image);
    // With the rows it is drawn over, which are empty.
    const tall = message("diagram", [() => `${image}\n\n\n`]);
    expect(tall.render(60).length).toBeGreaterThanOrEqual(drawn.length);
    expect(rows(drawn)[0]).toBe(" User");
  });

  it("fits every width, and draws nothing for no text", () => {
    const text = "A message with `code` and averyveryverylongword in it";
    for (let width = 1; width <= 100; width++)
      onBand(message(text).render(width), width);
    expect(message("").render(40)).toEqual([]);
  });

  it("is drawn again only when something changed, in the colors of a theme that did", () => {
    const one = message("Yes");
    const lines = one.render(40);
    expect(one.render(40)).toBe(lines);
    realTheme("light");
    one.invalidate();
    const light = one.render(40);
    expect(rows(light)).toEqual([" User     Yes"]);
    expect(light).not.toEqual(lines);
    one.setOutputPad(0);
    expect(rows(one.render(40))).toEqual(["User     Yes"]);
  });
});

describe("a command the user ran", () => {
  const ran = (
    command: string,
    output: string,
    end?: [number | undefined, boolean, unknown?, string?],
    untold = false,
  ) => {
    const one = new BashExecutionComponent(command, ui, untold, 1);
    if (output) one.appendOutput(output);
    one.setComplete(...((end ?? [0, false]) as [number, boolean]));
    return one;
  };
  const numbered = (count: number) =>
    `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

  it("is in the user's row with the end of its output, and all of it once opened", () => {
    const one = ran("git log", numbered(24));
    expect(rows(one.render(60))).toEqual([
      "",
      " User     ! git log",
      "          … 14 more lines",
      ...Array.from(
        { length: 10 },
        (_, index) => `          line ${index + 15}`,
      ),
    ]);
    onBand(one.render(60).slice(1), 60);
    expect(rows(one.render(20)).slice(2, 4)).toEqual([
      "          … 14 more",
      "          lines",
    ]);
    expect(one.handleMouse(click)).toEqual({ handled: true });
    expect(rows(one.render(60))).toHaveLength(26);
    // As ctrl+o has it.
    one.setExpanded(false);
    expect(rows(one.render(60))).toHaveLength(13);
  });

  it("is the first line of a longer one, and every line as it was typed once opened", () => {
    const one = ran('echo "a  b"\n\techo two\n', "a  b\ntwo\n");
    expect(rows(one.render(60)).slice(1)).toEqual([
      ' User     ! echo "a  b" … · 1 more line',
      "          a  b",
      "          two",
    ]);
    one.setExpanded(true);
    expect(rows(one.render(60)).slice(1)).toEqual([
      ' User     ! echo "a  b"',
      "            echo two",
      "          a  b",
      "          two",
    ]);
  });

  it("says how it ended, and that the model does not get it", () => {
    const head = (one: BashExecutionComponent) => rows(one.render(60)).slice(1);
    expect(head(ran("bun run lint", "1 error", [1, false]))).toEqual([
      " User   ✕ ! bun run lint · exit 1",
      "          1 error",
    ]);
    expect(head(ran("sleep 9", "", [undefined, true]))).toEqual([
      " User   ! ! sleep 9 · cancelled",
    ]);
    expect(head(ran("env", "", [0, false], true))).toEqual([
      " User     !! env · the model does not get it",
    ]);
    expect(
      head(ran("cat big", "end", [0, false, { truncated: true }, "/tmp/out"])),
    ).toEqual([
      " User     ! cat big",
      "          end",
      "          Only the end of the output is kept here. All of",
      "          it is in /tmp/out",
    ]);
  });

  it("goes on as its output comes, and stops as Pi's does", () => {
    const one = new BashExecutionComponent("make", ui, false, 1);
    try {
      expect(rows(one.render(60))[1]).toMatch(/^ User {3}… ! make · .*cancel$/);
      one.appendOutput("first\npart");
      expect(rows(one.render(60)).slice(2)).toEqual([
        "          first",
        "          part",
      ]);
      one.appendOutput("ly\n");
      expect(rows(one.render(60)).at(-1)).toBe("          partly");
      const lines = one.render(60);
      expect(one.render(60)).toBe(lines);
    } finally {
      one.setComplete(0, false);
    }
    expect(rows(one.render(60))[1]).toBe(" User     ! make");
    // What Pi records of it is Pi's.
    expect(one.getOutput()).toBe("first\npartly\n");
  });

  it("cuts a wide line of output with a mark, wraps it opened, and fits every width", () => {
    const one = ran("x", `${"wide ".repeat(30)}\ttab`);
    expect(rows(one.render(40))[2]).toMatch(/^ {10}wide .*…$/);
    one.setExpanded(true);
    expect(rows(one.render(40)).length).toBeGreaterThan(5);
    for (const opened of [false, true]) {
      one.setExpanded(opened);
      for (let width = 1; width <= 60; width++)
        for (const line of one.render(width).slice(1))
          expect(visibleWidth(line)).toBe(width);
    }
  });
});

describe("what Pi folds", () => {
  const skill = () =>
    new SkillInvocationMessageComponent({
      name: "diagnose",
      location: "/s/SKILL.md",
      content: "# How\n\nLook first.",
      userMessage: undefined,
    });

  it("keeps an image of a summary", () => {
    const image = "\x1b]1337;File=inline=1:AAAA\x07";
    const one = new CompactionSummaryMessageComponent(
      {
        role: "compactionSummary",
        summary: "diagram",
        tokensBefore: 500,
        timestamp: 0,
      },
      undefined,
      1,
      [() => image] as never,
    );
    one.setExpanded(true);
    expect(one.render(60).join("")).toContain(image);
  });

  it("is one row each, with its text under it once it is opened", () => {
    const folded = [
      [skill(), " Skill    Loaded diagnose", ["          How", ""]],
      [
        new CompactionSummaryMessageComponent({
          role: "compactionSummary",
          summary: "It was long.",
          tokensBefore: 182_400,
          timestamp: 0,
        }),
        ` Pi       Compacted from ${(182_400).toLocaleString()} tokens`,
        ["          It was long."],
      ],
      [
        new BranchSummaryMessageComponent({
          role: "branchSummary",
          summary: "It was tried.",
          fromId: "",
          timestamp: 0,
        }),
        " Pi       Summary of the branch you left",
        ["          It was tried."],
      ],
    ] as const;
    for (const [one, head, under] of folded) {
      expect(rows(one.render(60))).toEqual([head]);
      expect(one.render(60).join("")).not.toContain("\x1b[48");
      expect(drewOf(one)).toBe("closed");
      expect(one.handleMouse(click)).toEqual({ handled: true });
      const open = rows(one.render(60));
      expect(open.slice(0, 1 + under.length)).toEqual([head, ...under]);
      expect(drewOf(one)).toBe("apart");
      one.setExpanded(false);
      for (let width = 1; width <= 40; width++) {
        const lines = one.render(width);
        expect(lines).toHaveLength(1);
        expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(width);
      }
    }
  });
});

describe("the patch of Pi's components", () => {
  it("is laid once over Pi's own, however often the extension loads", () => {
    for (let load = 0; load < 3; load++) dressPi(theme);
    const kept = (
      UserMessageComponent.prototype as unknown as Record<
        symbol,
        { render: unknown }
      >
    )[Symbol.for("orca.pi/pis-drawing")];
    expect(kept?.render).toBe(PIS.user);
  });

  it("leaves to Pi what is of another shape, or what it cannot draw", () => {
    const one = new UserMessageComponent("Yes", undefined, 1);
    const pis = PIS.user.call(one, 40);
    expect(rows(one.render(40))).toEqual([" User     Yes"]);
    Object.assign(one, { markdownTransformers: undefined });
    expect(one.render(40)).toEqual(pis);
    expect(drewOf(one)).toBe("apart");
    const bash = new BashExecutionComponent("x", ui, false, 1);
    bash.setComplete(0, false);
    Object.assign(bash, { status: "paused" });
    expect(bash.render(40)).toEqual(PIS.bash.call(bash, 40));
    // And Pi's own answer to the mouse with it.
    expect(bash.handleMouse(click)).toBeUndefined();
    const broken = new UserMessageComponent("Yes", undefined, 1);
    dressPi(theme, () => {
      throw new Error("no");
    });
    expect(rows(broken.render(40)).join("")).toContain("Yes");
  });
});
