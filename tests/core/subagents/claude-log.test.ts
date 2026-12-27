import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolCallBlock } from "../../../src/core/subagents/events.ts";
import { createTranscript } from "../../../src/core/subagents/transcript.ts";
import {
  createTranscriptView,
  type TranscriptViewOptions,
} from "../../../src/core/subagents/view.ts";
import {
  writtenJson,
  writtenValue,
} from "../../../src/core/subagents/written-reply.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const CWD = "/work/repo";

beforeAll(() => {
  initTheme("dark");
});

/** A log as Claude's harness reports it, and its view. */
function log(options: Partial<TranscriptViewOptions> = {}, cwd = CWD) {
  const reducer = createTranscript({ id: "agent-1" });
  const view = createTranscriptView(
    { cwd, transcript: reducer.transcript },
    { requestRender: () => {}, ...options },
  );
  let calls = 0;
  return {
    reducer,
    view,
    /** What is drawn, without colours, the rows' padding and empty rows. */
    text: (height = 400, width = 100) =>
      view
        .render(width, height, theme)
        .map((line) => stripTerminalSequences(line).trim())
        .filter(Boolean)
        .join("\n"),
    call(name: string, args: Record<string, unknown>): string {
      const id = `call-${++calls}`;
      const block: ToolCallBlock = {
        type: "toolCall",
        id,
        name,
        arguments: args,
      };
      reducer.apply({
        type: "message",
        role: "assistant",
        content: [block],
        stopReason: "toolUse",
      });
      reducer.apply({ type: "tool.start", callId: id, name, args });
      return id;
    },
    result(callId: string, name: string, text: string, isError = false) {
      reducer.apply({
        type: "tool.result",
        callId,
        name,
        content: [{ type: "text", text }],
        isError,
      });
    },
    reply(text: string, stopReason: "stop" | "length" | "error" = "stop") {
      reducer.apply({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason,
      });
    },
  };
}

/** One settled call, folded and expanded. */
function drawn(
  name: string,
  args: Record<string, unknown>,
  result: string,
  isError = false,
) {
  const one = log();
  one.result(one.call(name, args), name, result, isError);
  const folded = one.text();
  one.view.setToolsExpanded(true);
  const expanded = one.text();
  one.view.setToolsExpanded(false);
  expect(one.text()).toBe(folded);
  return { folded, expanded };
}

describe("Claude's calls in an agent's log", () => {
  it("reads as Pi does, without Claude's line numbers", () => {
    const { folded, expanded } = drawn(
      "Read",
      { file_path: `${CWD}/src/table.txt`, offset: 9, limit: 3 },
      "     9→7\tseven\n    10→  eight\n    11→\n<note>12\tkept</note>",
    );
    expect(folded).toBe("Read     src/table.txt:9");
    expect(expanded).toBe(
      "Read     src/table.txt:9-11\n7   seven\neight\n<note>12   kept</note>",
    );
    // Numbers that do not count up are the file's own.
    expect(
      drawn("Read", { file_path: "/else/a.txt" }, "1\tone\n5\tfive").expanded,
    ).toBe("Read     /else/a.txt\none\n5   five");
    // An error is said folded too, and opened it is as it was.
    const failed = drawn(
      "Read",
      { file_path: "a.txt" },
      "1\tno such file",
      true,
    );
    expect(failed.folded).toBe("Read   ✕ a.txt · 1 no such file");
    expect(failed.expanded).toContain("1   no such file");
  });

  it("searches as Pi does", () => {
    const { folded, expanded } = drawn(
      "Grep",
      {
        pattern: "foo",
        path: `${CWD}/src`,
        glob: "*.ts",
        type: "ts",
        "-i": true,
        output_mode: "content",
        head_limit: 30,
      },
      Array.from({ length: 30 }, (_, i) => `a.ts:${i}:foo`).join("\n"),
    );
    expect(folded).toBe("Grep     /foo/ in src · *.ts, type ts, -i");
    expect(expanded).toMatch(
      /^Grep {5}\/foo\/ in src · \*\.ts, type ts, -i · at most 30\n/,
    );
    expect(expanded).toContain("a.ts:29:foo");
    const found = drawn("Glob", { pattern: "**/*.ts" }, "a.ts\nb.ts");
    expect(found.folded).toBe("Find     **/*.ts in .");
    expect(found.expanded).toBe("Find     **/*.ts in .\na.ts\nb.ts");
  });

  it("runs a command under the shell's label, its timeout in seconds", () => {
    const { folded, expanded } = drawn(
      "Bash",
      { command: "make\nmake test", timeout: 5000, description: "Build" },
      "built",
    );
    expect(folded).toBe("Shell    make · 1 more line");
    expect(expanded).toContain("make · timeout 5s\nmake test");
    expect(expanded).toContain("built");
    expect(drawn("Bash", { command: "false" }, "", true).folded).toContain(
      "✕ false",
    );
  });

  it("draws an edit from its texts and never from the file", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "claude-log-"));
    try {
      const file = path.join(cwd, "a.txt");
      fs.writeFileSync(file, "on disk\n");
      const one = log({}, cwd);
      const args = {
        file_path: file,
        old_string: "keep\n\told line\nend",
        new_string: "keep\n\tnew line\nend",
        replace_all: true,
      };
      const id = one.call("Edit", args);
      expect(one.text()).toBe("Write  … a.txt");
      one.result(id, "Edit", "The file has been updated.");
      // How often is not said, so no lines are counted.
      expect(one.text()).toBe("Write    a.txt · every occurrence");
      one.view.setToolsExpanded(true);
      const rows = one.text().split("\n");
      expect(rows).toEqual([
        "Write    a.txt · every occurrence",
        "keep",
        "-    old line",
        "+    new line",
        "end",
        "(every occurrence)",
      ]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("draws the whole of an edit whose recorded arguments were cut", () => {
    const same = "same line\n".repeat(2000);
    const { expanded } = drawn(
      "Edit",
      {
        file_path: "a.txt",
        old_string: `${same}before`,
        new_string: `${same}after`,
      },
      "ok",
    );
    expect(expanded).toContain("- before\n+ after");
    expect(expanded).not.toContain("truncated");
  });

  it("draws a huge edit without working out a diff", () => {
    const rows = (text: string) => `${text}\n`.repeat(4000);
    const words = (text: string) => `${text} `.repeat(8000);
    const apart = (text: string) =>
      `${`${text} `.repeat(1200)}\nsame\n`.repeat(3);
    for (const [old_string, new_string] of [
      [rows("aa"), rows("bb")],
      [words("aa"), words("bb")],
      [apart("aa"), apart("bb")],
    ] as const) {
      const start = performance.now();
      const one = log({ toolsExpanded: true });
      const args = { file_path: "a.txt", old_string, new_string };
      one.result(one.call("Edit", args), "Edit", "ok");
      const expanded = one.text(20_000);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(expanded).toMatch(/^Write {4}a\.txt · \+\d+ −\d+\n- aa/);
      expect(expanded).toContain("bb");
      expect(expanded.lastIndexOf("aa")).toBeLessThan(expanded.indexOf("bb"));
    }
  });

  it("shows a failed edit's error and no diff", () => {
    const { folded, expanded } = drawn(
      "Edit",
      { file_path: "a.txt", old_string: "x", new_string: "y" },
      "String to replace not found",
      true,
    );
    expect(folded).toBe("Write  ✕ a.txt · the text to replace is not there");
    expect(expanded).toBe("Write  ✕ a.txt\nString to replace not found");
  });

  it("writes as Pi does, and loads a skill under its label", () => {
    const content = Array.from({ length: 12 }, (_, i) => `row ${i}`).join("\n");
    const { folded, expanded } = drawn(
      "Write",
      { file_path: `${CWD}/a.txt`, content },
      "File created",
    );
    expect(folded).toBe("Write    a.txt · 12 lines");
    expect(expanded).toMatch(/^Write {4}a\.txt · 12 lines\nrow 0\n/);
    expect(expanded).toMatch(/\nrow 11$/);
    expect(drawn("Skill", { skill: "orca:run" }, "Launching").folded).toBe(
      "Skill    Loaded orca:run",
    );
  });

  it("gives any other call, and one whose arguments do not fit, Pi's short row", () => {
    const result = Array.from({ length: 12 }, (_, i) => `row ${i}`).join("\n");
    for (const [name, args] of [
      ["WebFetch", { url: "https://a.test", prompt: "x".repeat(200) }],
      ["Read", { file: "a.ts", why: "x".repeat(200) }],
      ["read", { file_path: "a.ts", why: "x".repeat(200) }],
    ] as const) {
      const { folded, expanded } = drawn(name, args, result);
      expect(folded.split("\n")[0]).toMatch(
        new RegExp(`^${name} (url|file|file_path)="`),
      );
      expect(folded).toContain("row 9");
      expect(folded).not.toContain("row 10");
      expect(expanded).toContain("x".repeat(80));
      expect(expanded).toContain("row 11");
    }
  });

  it("takes a null for an argument a model left out", () => {
    expect(
      drawn("read", { path: "a.ts", offset: null, limit: null }, "x").folded,
    ).toBe("Read     a.ts");
  });

  it("draws a call with the arguments it was checked with", () => {
    expect(
      drawn("grep", { pattern: "x", path: null, limit: null }, "a:1:x").folded,
    ).toBe("Grep     /x/ in .");
    expect(drawn("find", { pattern: "x", limit: null }, "a").folded).toBe(
      "Find     x in .",
    );
  });

  it("cuts off what is nested too deep to draw", () => {
    let deep: unknown = "end";
    for (let i = 0; i < 2500; i++) deep = [deep];
    const { folded, expanded } = drawn("Odd", { deep }, "ok");
    expect(folded).toContain("Odd deep=[[[");
    expect(expanded).toContain('"…"');
  });

  it("times a command only while it is seen to run", () => {
    expect(drawn("Bash", { command: "sleep 60" }, "ok").expanded).toBe(
      "Shell    sleep 60\nok",
    );
    // Drawn before it started, and next when it was over.
    const one = log({ toolsExpanded: true });
    one.reducer.apply({
      type: "message.start",
      content: [
        { type: "toolCall", id: "call-1", name: "Bash", arguments: {} },
      ],
    });
    one.text();
    one.result(one.call("Bash", { command: "ls" }), "Bash", "ok");
    expect(one.text()).toBe("Shell    ls\nok");
    const live = log({ toolsExpanded: true });
    const id = live.call("Bash", { command: "ls" });
    live.text();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 4000);
    live.result(id, "Bash", "ok");
    expect(live.text()).toMatch(/^Shell {4}ls · 4\.\ds\nok$/);
    clock.mockRestore();
  });

  it("draws nothing of a control sequence in a call or its result", () => {
    const one = log({ toolsExpanded: true });
    const bad = "\x1b]52;c;aGk=\x07\x9b2J";
    for (const [name, args] of [
      ["Read", { file_path: `a${bad}.ts` }],
      ["Write", { file_path: "a", content: bad }],
      ["Edit", { file_path: "a", old_string: "x", new_string: `y${bad}` }],
      [`Odd${bad}`, { [`k${bad}`]: [bad] }],
    ] as [string, Record<string, unknown>][])
      one.result(one.call(name, args), name, `text${bad}`, name === "Edit");
    const id = one.call("StructuredOutput", { [`k${bad}`]: `v${bad}` });
    one.result(id, "StructuredOutput", "ok");
    one.reply(JSON.stringify({ key: `v${bad}` }));
    const out = one.view.render(100, 400, theme).join("\n");
    expect(out).not.toContain("\x1b]52");
    expect(out).not.toContain("\x9b");
  });

  it("leaves a chat's calls and replies as they are", () => {
    const one = log({ chat: true });
    const id = one.call("Read", { file_path: "a.ts" });
    one.result(id, "Read", "1\tbody");
    one.result(
      one.call("StructuredOutput", { status: "done" }),
      "StructuredOutput",
      "ok",
    );
    one.reply('{"isDone": true}');
    const out = one.text();
    expect(out).toContain('"file_path": "a.ts"');
    expect(out).toContain("StructuredOutput");
    expect(out).toContain('{"isDone": true}');
  });
});

describe("an answer in JSON", () => {
  const answer = {
    currentBehavior: "It `works`.\n\nMostly.",
    openRisks: ["one", "two"],
    items: [{ id: "a_b_c", files: ["x.ts", "y.ts"], note: "Some words" }],
    nothing: [],
  };
  const written = [
    "Current behavior",
    "It works.",
    "Mostly.",
    "Open risks",
    "- one",
    "- two",
    "Items",
    "1. Id: a_b_c",
    "- Files: x.ts, y.ts",
    "- Note: Some words",
    "Nothing",
    "none",
  ].join("\n");

  it("is drawn as a written reply, whether a call or the reply gave it", () => {
    const one = log();
    const id = one.call("StructuredOutput", answer);
    expect(one.text()).toMatch(/^StructuredOutput currentBehavior=/);
    one.result(id, "StructuredOutput", "Structured output provided");
    expect(one.text()).toBe(written);
    one.view.setToolsExpanded(true);
    one.view.invalidate();
    expect(one.text()).toBe(written);

    const other = log();
    other.reply(JSON.stringify(answer, null, 2));
    expect(other.text()).toBe(written);
  });

  it("is whole where the call's own arguments were cut", () => {
    const one = log();
    const words = `${"word ".repeat(8000)}end`;
    one.result(
      one.call("StructuredOutput", { report: words }),
      "StructuredOutput",
      "ok",
    );
    expect(one.text(2000)).toMatch(/word end$/);
  });

  it("stays a call when it failed or was cut off", () => {
    const failed = log();
    failed.result(
      failed.call("StructuredOutput", answer),
      "StructuredOutput",
      "does not match schema",
      true,
    );
    expect(failed.text()).toMatch(/^StructuredOutput .*\ndoes not match/s);
    const cut = log();
    cut.call("StructuredOutput", answer);
    cut.text();
    cut.reducer.finalize({ status: "aborted" });
    expect(cut.text()).toMatch(/^StructuredOutput .*\n\[interrupted/s);
  });

  it("stays as it is when it is not one whole JSON value or did not end well", () => {
    const json = '{"isDone": true}';
    for (const [text, stop] of [
      [`Here: ${json}`, "stop"],
      [`${json} trailing`, "stop"],
      ["{}", "stop"],
      ['"text"', "stop"],
      [json, "length"],
      [json, "error"],
    ] as const) {
      const one = log();
      one.reply(text, stop);
      expect(one.text()).toContain(text);
    }
  });

  it("reads a reply's text blocks as the harness does", () => {
    const one = log();
    one.reducer.apply({
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: '{"count":1' },
        { type: "text", text: "2}" },
      ],
      stopReason: "stop",
    });
    expect(one.text()).toContain('{"count":1');
    expect(one.text()).not.toContain("12");
  });

  it("settles from a streaming reply, and keeps whoever scrolled into it at its start", () => {
    const list = Array.from({ length: 60 }, (_, i) => `finding ${i}`);
    const text = JSON.stringify({ allFindings: list }, null, 2);
    const one = log();
    one.reply("before");
    one.reducer.apply({
      type: "message.start",
      content: [{ type: "text", text: text.slice(0, -20) }],
    });
    expect(one.text(10)).toContain("finding 5");
    one.view.scrollBy(-15);
    one.view.render(100, 10, theme);
    expect(one.view.following).toBe(false);
    one.reply(text);
    expect(one.text(10)).toMatch(/^All findings\n- finding 0\n/);
    expect(one.view.following).toBe(false);
    one.reply("after");
    expect(one.text(10)).toMatch(/^All findings\n- finding 0\n/);
    one.view.follow();
    expect(one.text(10)).toMatch(/after$/);
  });

  it("holds the place of whoever reads above it", () => {
    const one = log();
    for (let i = 0; i < 20; i++) one.reply(`reply ${i}`);
    const id = one.call("StructuredOutput", answer);
    one.text(10);
    one.view.scrollBy(-12);
    const before = one.text(10);
    one.result(id, "StructuredOutput", "ok");
    expect(one.text(10)).toBe(before);
  });
});

describe("JSON as Markdown", () => {
  it("puts nested objects under headings or in lists", () => {
    expect(
      writtenValue({
        report: { whatItDoes: "a\nb", check: { run: "make", timeout: 5 } },
        "src/__a__.ts": null,
      }),
    ).toBe(
      [
        "## Report",
        "### What it does",
        "a\nb",
        "### Check",
        "- **Run:** `make`\n- **Timeout:** 5",
        "## src/\\_\\_a\\_\\_.ts",
        "_none_",
      ].join("\n\n"),
    );
    expect(writtenJson('[{"a": "x\\ny", "b": [["c"]]}]')).toBe(
      "1. **A:**\n\n   x\n   y\n   - **B:**\n\n     1. - c",
    );
  });

  /** `value` as the only field of an answer, drawn, without the heading. */
  const shown = (value: unknown) => {
    const one = log();
    one.reply(JSON.stringify({ it: value }));
    return one.text().replace(/^It\n/, "");
  };

  it("draws every character of a text that only looks like Markdown", () => {
    for (const text of [
      "grep -E 'a.*|b.*' foo",
      "[src/foo.ts:1]: missing",
      "[a](b) ![c](d) [e][f]",
      'X=$(ls src/**/*.ts test/*.ts) && echo "$X" \\| a\\.b \\[x\\] \\(y\\)',
      "src/__tests__/a.ts and __init__ of _x_",
      "{**/*.ts,**/*.js} **/x/** f(*args, **kwargs)",
      "a <!-- b --> <T> <b>c</b> ~~d~~ &amp; $$e$$",
      "``` and `` and `open",
      "# no heading",
      "- no list",
      "1. no list",
      "> no quote",
      "---",
      "***",
      "**/x/**",
      "https://a.test/a_b_c/__d__?e=*f* and __g__",
      "ends in \\",
      "\\[x\\] at the start",
      "[`a]: b` [https://a.test/$]:/b www.a_b.test/__c__",
    ]) {
      expect(shown(text)).toBe(text);
      expect(shown([text])).toBe(`- ${text}`);
      expect(shown([{ note: text }])).toBe(`1. Note: ${text}`);
      // In a text of several lines a list or a heading is one.
      if (!/^(?:[-#>*]|1\.)/.test(text))
        expect(shown(`first\n\n${text}\n${text}`)).toBe(
          `first\n${text}\n${text}`,
        );
    }
  });

  it("numbers each entry of a list, whatever its first field holds", () => {
    const one = log();
    one.reply(
      JSON.stringify({
        solutions: [
          { correction: "one\n\ntwo", tradeoffs: "a b" },
          { correction: ["x y", "z"], tradeoffs: "c d" },
          { correction: "three", tradeoffs: "e f" },
        ],
      }),
    );
    expect(one.text()).toBe(
      [
        "Solutions",
        "1. Correction:",
        "one",
        "two",
        "- Tradeoffs: a b",
        "2. Correction:",
        "- x y",
        "- z",
        "- Tradeoffs: c d",
        "3. Correction: three",
        "- Tradeoffs: e f",
      ].join("\n"),
    );
  });

  it("draws a command or a script to the letter", () => {
    const one = log();
    const run = 'test -z "`git status --porcelain`" && a **b** ``c``';
    one.reply(
      JSON.stringify({
        candidate: "#!/bin/bash\n# npm ci\n\n```\n- x\n    y *z*\n",
        check: "# npm ci",
        checks: [{ id: "lint", run }],
        finalAcceptance: [{ command: "sh", args: ["-c", "`a` *b*"] }],
      }),
    );
    const rows = one.view
      .render(100, 400, theme)
      .map((row) => stripTerminalSequences(row).trimEnd().slice(1));
    expect(rows.slice(1)).toEqual([
      "Candidate",
      "",
      "```",
      "  #!/bin/bash",
      "  # npm ci",
      "",
      "  ```",
      "  - x",
      "      y *z*",
      "```",
      "",
      "Check",
      "",
      "# npm ci",
      "",
      "Checks",
      "",
      "1. Id: lint",
      `    - Run: ${run}`,
      "",
      "Final acceptance",
      "",
      "1. Command: sh",
      "    - Args:",
      "",
      "        - -c",
      "        - `a` *b*",
    ]);
  });

  it("draws the Markdown an agent does write", () => {
    expect(shown("a **bold `x_*` one** and `$y_*`")).toBe(
      "a bold x_* one and $y_*",
    );
    expect(
      writtenValue({
        it: "# Head\n\n- a_b\n  1. c*\n\n> d\n\n```sh\necho $x_* [a]: b\n```\n\n    code_*\n\nend_*",
      }),
    ).toBe(
      "## It\n\n# Head\n\n- a\\_b\n  1. c\\*\n\n> d\n\n```sh\necho $x_* [a]: b\n```\n\n    code_*\n\nend\\_\\*",
    );
  });

  it("takes time in proportion to the text", () => {
    for (const part of [
      "a",
      "`",
      "**a ",
      "[",
      "a:",
      "https://",
      "~",
      "- ",
      "\\",
    ]) {
      const text = JSON.stringify({ it: `x ${part.repeat(100_000)}` });
      const start = performance.now();
      writtenJson(text);
      writtenJson(JSON.stringify({ it: `x\n${part.repeat(100_000)}\`` }));
      expect(performance.now() - start, part).toBeLessThan(1500);
    }
  });

  it("ends a code block an agent left open with its field", () => {
    expect(writtenValue({ a: "```ts\nlet x", b: "c" })).toBe(
      "## A\n\n```ts\nlet x\n```\n\n## B\n\nc",
    );
  });

  it("leaves what is nested too deep for the stack alone", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    expect(() => writtenJson(deep)).not.toThrow();
    expect(writtenJson(`${"[".repeat(20)}1${"]".repeat(20)}`)).toContain(
      "[1\\]",
    );
  });
});
