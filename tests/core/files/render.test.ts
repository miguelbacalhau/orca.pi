import { homedir } from "node:os";
import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createWriteToolDefinition,
  initTheme,
  type ToolDefinition,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
  fileRenderers,
  writesFile,
  writtenFile,
} from "../../../src/core/files/api.ts";
import { type CallGroups, ReplyCalls } from "../../../src/core/shell/api.ts";
import { plain } from "../conversation/fixture.ts";

beforeAll(() => initTheme("dark"));

const DIFF = " 1 same\n-2 old\n+2 new\n+3 more\n 4 end";

/** A reply's calls as Pi's chat has them, grouped as its session would. */
function chat() {
  const replies = new ReplyCalls();
  let running = true;
  const groups: CallGroups = {
    of: (id) => replies.of(id, running),
    drawn: (id, row) => {
      replies.expand(id, row.expanded);
      if (row.waiting) replies.call(id);
    },
    noted: (id, details, args) => {
      replies.came(id);
      replies.note(id, writtenFile(details, args));
    },
  };
  const definitions = {
    edit: createEditToolDefinition("/r"),
    write: createWriteToolDefinition("/r"),
    find: createFindToolDefinition("/r"),
    grep: createGrepToolDefinition("/r"),
    ls: createLsToolDefinition("/r"),
  };
  const made: ToolExecutionComponent[] = [];
  const call = (name: keyof typeof definitions, args: object) => {
    const id = `c${made.length}`;
    const component = new ToolExecutionComponent(
      name,
      id,
      args,
      {},
      fileRenderers(name, definitions[name] as never, groups),
      { requestRender: () => {} } as never,
      "/r",
    );
    made.push(component);
    return {
      component,
      end: (text: string, details?: object, isError = false) => {
        component.updateResult({
          content: [{ type: "text", text }],
          ...(details ? { details } : {}),
          isError,
        });
        if (isError) replies.fail(id);
        return component;
      },
    };
  };
  const edit = (path: string, details: object = { diff: DIFF }) =>
    call("edit", { path, edits: [{ oldText: "old", newText: "new" }] }).end(
      "ok",
      details,
    );
  return {
    call,
    edit,
    made,
    replies,
    over: () => {
      running = false;
    },
    screen: (width = 80) =>
      made.flatMap((component) => {
        const rows = component.render(width);
        for (const row of rows)
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
        return plain(rows).map((row) => row.trimEnd());
      }),
  };
}

describe("what the model writes", () => {
  it("is its file and what the edit changed, once it did", () => {
    const c = chat();
    const { end } = c.call("edit", { path: "/r/src/a.ts", edits: [] });
    expect(c.screen()).toEqual(["", " Write  … src/a.ts"]);
    end("ok", { diff: DIFF });
    expect(c.screen()).toEqual(["", " Write    src/a.ts · +2 −1"]);
  });

  it("is its file and how long that is, for one written whole", () => {
    const c = chat();
    const { end } = c.call("write", { path: "b.ts", content: "a\nb\n" });
    // Not how much was written, while it is not.
    expect(c.screen()).toEqual(["", " Write  … b.ts"]);
    end("ok");
    expect(c.screen()).toEqual(["", " Write    b.ts · 2 lines"]);
  });

  it("keeps the empty lines that a file begins with, once opened", () => {
    const c = chat();
    const content = "\n#!/bin/sh\necho ok\n";
    c.call("write", { path: "s.sh", content }).end("ok").setExpanded(true);
    expect(c.screen()).toEqual([
      "",
      " Write    s.sh · 3 lines",
      "",
      "          #!/bin/sh",
      "          echo ok",
    ]);
  });

  it("says of a call that the model's limit cut short that it did not run", () => {
    const c = chat();
    const { end } = c.call("write", { path: "a.ts", content: "half of" });
    // Pi's own words, which are for the model.
    end(
      'Tool call "write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
      undefined,
      true,
    );
    expect(c.screen()).toEqual([
      "",
      " Write  ✕ a.ts · Not run: the model's reply reached its length limit",
    ]);
    c.made[0]?.setExpanded(true);
    expect(c.screen().join("\n")).not.toMatch(/half of|Re-issue/);
  });

  it("counts no lines of what a transcript kept only a part of", () => {
    // As `core/subagents` ends what it cuts.
    const content = `${"123456789\n".repeat(40)}… [truncated, 39 KB total]`;
    const cut = chat();
    cut.call("write", { path: "a.txt", content }).end("ok");
    expect(cut.screen()).toEqual(["", " Write    a.txt"]);
    const diff = `${"-old\n".repeat(40)}… [truncated]`;
    const long = chat();
    long.call("edit", { path: "a.txt", edits: [] }).end("ok", { diff });
    expect(long.screen()).toEqual(["", " Write    a.txt"]);
  });

  it("is one row for a reply, by the files and with no sum of lines", () => {
    const c = chat();
    c.edit("src/session.ts");
    c.call("write", { path: "tests/steer.test.ts", content: "x" });
    expect(c.screen()).toEqual([
      "",
      " Write  … 2 changes so far · tests/steer.test.ts",
    ]);
    c.over();
    c.made[1]?.updateResult({ content: [], isError: false });
    expect(c.screen()).toEqual([
      "",
      " Write    2 files · session.ts, steer.test.ts",
    ]);
    // The same file again is no other file.
    c.edit("/r/src/session.ts");
    c.edit("src/groups.ts");
    c.edit("src/line.ts");
    c.edit("src/more.ts");
    expect(c.screen()).toEqual([
      "",
      " Write    5 files · session.ts, steer.test.ts, groups.ts, 2 more",
    ]);
    // Names give way as one, and what failed does not.
    c.call("edit", { path: "gone.ts", edits: [] }).end("no", undefined, true);
    expect(c.screen()).toEqual([
      "",
      " Write    5 files · 1 failed · session.ts, steer.test.ts, groups.ts, 2 more",
    ]);
    expect(c.screen(48)).toEqual(["", " Write    5 files · 1 failed"]);
  });

  it("counts the changes where all of them were to one file", () => {
    const c = chat();
    c.edit("a.ts");
    c.edit("a.ts");
    c.over();
    expect(c.screen()).toEqual(["", " Write    a.ts · 2 changes"]);
    // However the model spelled it.
    const spelled = chat();
    for (const file of ["a.ts", "./a.ts", "src/../a.ts", "/r/a.ts"])
      spelled.edit(file);
    spelled.over();
    // As Pi writes a file that was given as a mention.
    spelled.edit("@a.ts");
    expect(spelled.screen()).toEqual(["", " Write    a.ts · 5 changes"]);
    const home = chat();
    home.edit("~/a");
    home.edit(`${homedir()}/a`);
    home.over();
    expect(home.screen()).toEqual(["", " Write    ~/a · 2 changes"]);
    const alike = chat();
    alike.edit("a  b");
    alike.edit("a b");
    alike.over();
    expect(alike.screen()).toEqual(["", " Write    2 files · a  b, a b"]);
    const none = chat();
    for (const _ of [1, 2])
      none.call("edit", { path: "a.ts", edits: [] }).end("no", undefined, true);
    none.over();
    expect(none.screen()).toEqual(["", " Write    2 changes failed"]);
  });

  it("says why one failed in words, and wraps them", () => {
    const c = chat();
    c.call("edit", { path: "src/core/shell/session.ts", edits: [] }).end(
      "Could not find the exact text in src/core/shell/session.ts. The old text must match exactly including all whitespace and newlines.",
      undefined,
      true,
    );
    expect(c.screen(60)).toEqual([
      "",
      " Write  ✕ src/core/shell/session.ts · the text to replace",
      "          is not there",
    ]);
    c.made[0]?.setExpanded(true);
    expect(c.screen(100).slice(1)).toEqual([
      " Write  ✕ src/core/shell/session.ts",
      "          Could not find the exact text in src/core/shell/session.ts. The old text must match",
      "          exactly including all whitespace and newlines.",
    ]);
  });

  it("opens all of a reply's, with the diff of an edit and the whole of a file", () => {
    const c = chat();
    c.edit("a.ts");
    const content = Array.from({ length: 20 }, (_, n) => `const n = ${n};`);
    c.call("write", { path: "b.ts", content: content.join("\n") })
      .end("ok")
      .setExpanded(true);
    c.over();
    const screen = c.screen();
    expect(screen.slice(0, 7)).toEqual([
      "",
      " Write    a.ts · +2 −1",
      "           1 same",
      "          -2 old",
      "          +2 new",
      "          +3 more",
      "           4 end",
    ]);
    expect(screen.slice(7, 10)).toEqual([
      "",
      " Write    b.ts · 20 lines",
      "          const n = 0;",
    ]);
    expect(screen.at(-1)).toBe("          const n = 19;");
  });

  it("is these calls, named by the file they were given", () => {
    expect(["write", "edit", "bash", "read"].filter(writesFile)).toEqual([
      "write",
      "edit",
    ]);
    expect(writtenFile(undefined, { file_path: "a\nb.ts" })).toBe("a\nb.ts");
    expect(writtenFile(undefined, null)).toBe("");
  });
});

describe("what the model looks for", () => {
  it("is a row each: what and where, and what was found once it is opened", () => {
    const c = chat();
    c.call("find", { pattern: "*.ts", path: "/r/src", limit: 9 }).end("a.ts");
    c.call("grep", { pattern: "x  y", glob: "*.md" }).end("a.md:1:x  y");
    c.call("ls", { path: "src" }).end("a.ts");
    expect(c.screen()).toEqual([
      "",
      " Find     *.ts in src",
      "",
      " Grep     /x  y/ in . · *.md",
      "",
      " List     src",
    ]);
    for (const component of c.made) component.setExpanded(true);
    expect(c.screen()).toEqual([
      "",
      " Find     *.ts in src · at most 9",
      "          a.ts",
      "",
      " Grep     /x  y/ in . · *.md",
      "          a.md:1:x  y",
      "",
      " List     src",
      "          a.ts",
    ]);
  });

  it("says why it failed", () => {
    const c = chat();
    c.call("ls", { path: "gone" }).end(
      "Path not found: /r/gone",
      undefined,
      true,
    );
    expect(c.screen()).toEqual([
      "",
      " List   ✕ gone · Path not found: /r/gone",
    ]);
  });
});

describe("the look of another extension", () => {
  it("stays its own, of a tool of its own and of one of Pi's names", () => {
    const own = {
      renderCall: () => ({ render: () => ["mine"], invalidate() {} }),
    };
    expect(fileRenderers("deploy", own)).toBe(own);
    expect(fileRenderers("constructor", own)).toBe(own);
    expect(fileRenderers("edit", own)).toBe(own);
    // Either half of one of Pi's is enough.
    const half = {
      ...createWriteToolDefinition("/r"),
      renderResult: () => new Text("saved remotely"),
    };
    expect(fileRenderers("write", half as never)).toBe(half);
    // One that only runs differently, and draws as Pi does, is drawn as Pi's.
    const remote = { ...createEditToolDefinition("/r") } as ToolDefinition;
    expect(fileRenderers("edit", remote).renderShell).toBe("self");
  });
});
