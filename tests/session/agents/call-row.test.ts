import {
  initTheme,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { spokenReason } from "../../../src/session/agents/api.ts";
import {
  SPAWN_AGENT,
  spawnPresentation,
} from "../../../src/session/spawn/api.ts";
import {
  DATA_NOTE,
  TMPDIR_REMEDY,
  WEB_RESEARCH,
  webPresentation,
} from "../../../src/session/web/api.ts";
import { plain } from "../../core/conversation/fixture.ts";
import { styleThrough } from "../../core/theme/stub.ts";

beforeAll(() => initTheme("dark"));

interface Result {
  text?: string;
  details?: object;
  isError?: boolean;
  partial?: boolean;
  durationMs?: number;
}

/** The rows of a call as Pi's chat draws them, without the empty one before. */
function rows(
  name: string,
  args: object,
  result?: Result,
  { expanded = false, width = 100 } = {},
): string[] {
  const component = new ToolExecutionComponent(
    name,
    "c1",
    args,
    {},
    (name === SPAWN_AGENT ? spawnPresentation() : webPresentation()) as never,
    { requestRender: () => {} } as never,
    "/r",
  );
  component.setExpanded(expanded);
  if (result)
    component.updateResult(
      {
        content: result.text ? [{ type: "text", text: result.text }] : [],
        details: result.details,
        isError: result.isError === true,
        ...(result.durationMs === undefined
          ? {}
          : { durationMs: result.durationMs }),
      } as never,
      result.partial === true,
    );
  const drawn = component.render(width);
  for (const row of drawn) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
  expect(drawn[0]).toBe("");
  return plain(drawn.slice(1)).map((row) => row.trimEnd());
}

const agent = (
  result?: Result,
  options?: { expanded?: boolean; width?: number },
  args: object = {
    title: "Second look at the grouping",
    prompt: "Read src/a.ts.\nSay what breaks.",
  },
) => rows(SPAWN_AGENT, args, result, options);
const web = (
  result?: Result,
  options?: { expanded?: boolean; width?: number },
) =>
  rows(
    WEB_RESEARCH,
    {
      title: "How terminal agents draw tool calls",
      question: "Which do?\nAs of today.",
    },
    result,
    options,
  );

const runs = "openai/gpt-6.3-astra, high thinking";
const claude = "claude-opus-5-6 on Claude Code, high thinking";

describe("the row of a call that runs an agent", () => {
  it("says what it is about, what the agent does now and on which model", () => {
    expect(agent()).toEqual([
      " Agent  … Second look at the grouping · Starting",
    ]);
    expect(
      agent({
        partial: true,
        details: { runs, activity: "Reading groups.ts" },
      }),
    ).toEqual([
      " Agent  … Second look at the grouping · Reading groups.ts · gpt-6.3-astra",
    ]);
    expect(
      agent(
        { partial: true, details: { runs, activity: "Reading groups.ts" } },
        { width: 60 },
      ),
    ).toEqual([" Agent  … Second look at the grouping · Reading groups.ts"]);
    expect(
      web({ partial: true, details: { activity: "Reading 3 pages" } }),
    ).toEqual([
      " Web    … How terminal agents draw tool calls · Reading 3 pages",
    ]);
  });

  it("says once it answered how long it took, and nothing of the task or the answer", () => {
    expect(
      agent({
        text: "note\n\nNothing breaks.",
        details: { runs: claude, answer: "Nothing breaks." },
        durationMs: 134_000,
      }),
    ).toEqual([
      " Agent    Second look at the grouping · claude-opus-5-6 · 2m14s",
    ]);
    expect(
      web({
        text: `${DATA_NOTE}\n\nThey do.`,
        details: { links: 6 },
        durationMs: 71_000,
      }),
    ).toEqual([
      " Web      How terminal agents draw tool calls · 6 links · 1m11s",
    ]);
    expect(web({ text: "x", details: { links: 1 } })).toEqual([
      " Web      How terminal agents draw tool calls · 1 link",
    ]);
  });

  it("shows, opened, what it ran on and the start of the task and of the answer, with how much more there is", () => {
    const long = Array.from({ length: 30 }, (_, n) => `Point ${n}.`);
    expect(
      agent(
        {
          text: "what only the model is told",
          details: { runs, answer: long.join("\n") },
          durationMs: 9000,
        },
        { expanded: true },
        {
          title: "A look",
          prompt: ["Read this.", "", "And that.", "More.", "Last."].join("\n"),
        },
      ),
    ).toEqual([
      " Agent    A look · openai/gpt-6.3-astra on Pi, high thinking · 9s",
      "          Read this.",
      "",
      "          And that.",
      "          More. … 1 more line",
      "",
      ...long.slice(0, 11).map((line) => `          ${line}`),
      "          Point 11. … 18 more lines",
    ]);
    // Of one long line, by its words.
    const words = agent(
      { text: "x", details: { runs, answer: "word ".repeat(1000) } },
      { expanded: true },
    );
    expect(words.at(-1)).toMatch(/word … 7\d\d more words$/);
    const answered = web(
      {
        text: `${DATA_NOTE}\n\nThey do.\n\nSources:\n- https://a.test`,
        details: { links: 1 },
      },
      { expanded: true },
    );
    expect(answered).toEqual([
      " Web      How terminal agents draw tool calls · 1 link · claude-sonnet-5-6 on Claude Code",
      "          Which do?",
      "          As of today.",
      "",
      "          They do.",
      "",
      "          Sources:",
      "          - https://a.test",
    ]);
  });

  it("says why it failed, for the user and never what the model was told", () => {
    const failed = {
      isError: true,
      text: "The agent failed. It was asked for on x, and its harness said: usage limit reached",
      details: {
        asked: claude,
        failed: "The agent failed: usage limit reached",
        more: "Resets at 5.",
      },
      durationMs: 3000,
    };
    expect(agent(failed)).toEqual([
      " Agent  ✕ Second look at the grouping · usage limit reached · claude-opus-5-6 · 3s",
    ]);
    // Narrower, it is wrapped and loses nothing.
    expect(agent(failed, { width: 60 })).toEqual([
      " Agent  ✕ Second look at the grouping · usage limit reached",
      "          · claude-opus-5-6 · 3s",
    ]);
    // Nothing says that the model ran.
    const opened = agent(failed, { expanded: true, width: 200 }).join("\n");
    expect(opened).toContain(`asked for ${claude}`);
    expect(opened).toContain("Resets at 5.");
    expect(opened).not.toContain("its harness said");
    expect(
      agent({
        isError: true,
        text: "The agent was cancelled.",
        details: { failed: "The agent was cancelled." },
      }),
    ).toEqual([" Agent  ✕ Second look at the grouping · cancelled"]);
    expect(web({ isError: true, text: "Web research was cancelled." })).toEqual(
      [" Web    ✕ How terminal agents draw tool calls · cancelled"],
    );
  });

  it("says what to do where nobody is signed in, since Pi's /login is another", () => {
    const needs =
      "Web research runs on Claude Code: `claude` must be installed and signed in. To sign in, run `claude` in a terminal, then ask again: Pi's /login is another login.";
    const text = `Web research failed: Not logged in · Please run /login\n${needs}`;
    const said = (options?: { expanded?: boolean }) =>
      web({ isError: true, text }, options)
        .map((row) => row.trim())
        .join(" ");
    expect(said()).toContain("to sign in, run `claude` in a terminal");
    expect(said({ expanded: true })).toContain(needs);
    expect(
      web({
        isError: true,
        text: `Web research failed: usage limit reached\n${needs}`,
      }).join(" "),
    ).not.toContain("in a terminal");
    expect(
      web({
        isError: true,
        text: `Web research needs a temporary directory outside every Git checkout, and /home/${"deep/".repeat(40)}tmp is inside /home/deep. ${TMPDIR_REMEDY}`,
      })
        .map((row) => row.trim())
        .join(" "),
    ).toContain("Set TMPDIR to one that is, then start Pi again");
  });

  it("keeps what the user is to do, wherever its line says it", () => {
    const failed = "Authorization failed. Run /login to authenticate.";
    const row = { details: { failed }, isError: true };
    expect(agent(row, { width: 100 })).toEqual([
      " Agent  ✕ Second look at the grouping · Authorization failed. Run /login to authenticate",
    ]);
    // One that is too long for the heading is whole under it.
    const long = `${"It went on. ".repeat(30)}Run /login.`;
    const opened = agent(
      { details: { failed: long }, isError: true },
      { expanded: true, width: 100 },
    );
    expect(opened.join(" ")).toContain("Run /login.");
    // What to do comes after all that its harness printed.
    const more = `${"at a worker\n".repeat(20)}Sign in first.`;
    const whole = agent(
      { details: { failed: "Service unavailable", more }, isError: true },
      { expanded: true, width: 100 },
    );
    expect(whole.at(-1)).toBe("          Sign in first.");
  });

  it("bounds a refusal of Pi's own, which repeats the call's arguments", () => {
    const echoed = `Validation failed for tool "spawn_agent":\n  - prompt: expected string\n\nReceived arguments:\n{\n  "x": "${"x".repeat(9000)}"\n}`;
    expect(agent({ isError: true, text: echoed })).toEqual([
      " Agent  ✕ Second look at the grouping · The model got the call wrong",
    ]);
    // A call without a title does not say its task in the place of that.
    expect(
      agent(
        { isError: true, text: echoed },
        { width: 100 },
        { prompt: "Read it" },
      ),
    ).toEqual([" Agent  ✕ The model got the call wrong"]);
    const opened = agent({ isError: true, text: echoed }, { expanded: true });
    // Which breach it was, and none of what it was given.
    expect(opened.join("\n")).toContain("- prompt: expected string");
    expect(opened.join("\n")).not.toMatch(/Received|xxx|Validation/);
    expect(agent({ isError: true })).toEqual([
      " Agent  ✕ Second look at the grouping · it failed",
    ]);
  });

  it("is titled in one bounded line of plain text, an older call by the first words of its task", () => {
    const title = (args: object, result?: Result) =>
      agent(result, { width: 200 }, args)[0];
    const done = { text: "Fine" };
    expect(title({ prompt: "Review src/a.ts.\nSay what breaks." }, done)).toBe(
      " Agent    Review src/a.ts.",
    );
    expect(title({ title: " \n", prompt: "Look" }, done)).toBe(
      " Agent    Look",
    );
    expect(
      title({ title: "a \u001b[31mred\u001b[0m\u0007\none", prompt: "x" }),
    ).toBe(" Agent  … a red one · Starting");
    const long = title({ title: "which ".repeat(100), prompt: "x" });
    expect(long).toMatch(/which… · Starting$/);
    expect(long?.length).toBeLessThan(110);
    // While its arguments still come in.
    expect(title({})).toBe(" Agent  … Starting");
    // Of a new call the title may come after the task, which is not one.
    expect(title({ prompt: "Can we ship?" })).toBe(" Agent  … Starting");
    // Nor once it was cut off there.
    expect(
      title(
        { prompt: "Can we ship?" },
        { text: "Operation aborted", isError: true },
      ),
    ).toBe(" Agent  ✕ Operation aborted");
  });

  it("is the agents' pink", () => {
    const fg = (color: string, text: string) => `<${color}>${text}</>`;
    for (const [appearance, ink] of [
      ["dark", "pink"],
      ["light", "darkpink"],
    ]) {
      const theme = {
        appearance,
        fg,
        style: styleThrough(fg),
        bold: (text: string) => text,
      } as unknown as Theme;
      expect(
        spawnPresentation()
          .renderCall?.({ title: "A look" }, theme, { state: {} } as never)
          .render(200)[0],
      ).toContain(`<${ink}>Agent</>`);
    }
  });
});

describe("spokenReason", () => {
  it("is the finding, without the subject the row has and without advice to the model", () => {
    for (const [said, spoken] of [
      ["The agent failed: usage limit reached", "usage limit reached"],
      [
        "The agent was stopped after 15m00s without an answer. Give it a narrower task.",
        "stopped after 15m00s without an answer",
      ],
      [
        "No agent was started: its task is too long.",
        "No agent was started: its task is too long",
      ],
      ["Web research needs a question.", "Web research needs a question"],
    ])
      expect(spokenReason(said ?? "")).toBe(spoken);
  });
});
