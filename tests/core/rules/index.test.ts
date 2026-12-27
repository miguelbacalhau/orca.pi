import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type BeforeAgentStartEventResult,
  buildContextEntries,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRulesRenderer } from "../../../src/core/rules/api.ts";
import rulesExtension from "../../../src/core/rules/index.ts";
import { theme } from "../conversation/fixture.ts";

let dir: string;
let repo: string;
let rulesDir: string;

async function file(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orca-rules-index-")));
  repo = join(dir, "repo");
  rulesDir = join(repo, ".claude", "rules");
  vi.stubEnv("HOME", join(dir, "home"));
  await file(join(rulesDir, "always.md"), "Always rule.");
  await file(
    join(rulesDir, "ts.md"),
    '---\npaths: "src/**/*.ts"\n---\nTypeScript rule.',
  );
  await file(join(rulesDir, "docs.md"), "---\npaths: docs/**\n---\nDocs rule.");
  await file(join(repo, "src", "a.ts"), "");
  await file(join(repo, "src", "b.ts"), "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The extension wired onto a recording `pi`, with its handlers exposed. */
function wired(initial: SessionEntry[] = [], gitTop: string | null = repo) {
  const handlers = new Map<string, Handler>();
  let entries = initial;
  const appendEntry = vi.fn();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
    },
    exec: async () =>
      gitTop === null
        ? { stdout: "", stderr: "fatal", code: 128 }
        : { stdout: `${gitTop}\n`, stderr: "", code: 0 },
    registerEntryRenderer: () => {},
    appendEntry,
  } as unknown as ExtensionAPI;
  rulesExtension(pi);
  const notify = vi.fn();
  const ctx = {
    cwd: repo,
    ui: { notify },
    sessionManager: { buildContextEntries: () => buildContextEntries(entries) },
  } as unknown as ExtensionContext;
  const emit = (event: string, payload: object = {}) =>
    handlers.get(event)?.({ type: event, ...payload }, ctx);
  return {
    notify,
    appendEntry,
    setEntries: (next: SessionEntry[]) => {
      entries = next;
    },
    start: () => emit("session_start", { reason: "startup" }),
    prompt: (systemPrompt: string) =>
      emit("before_agent_start", { prompt: "", systemPrompt }) as
        | BeforeAgentStartEventResult
        | undefined,
    result: (toolName: string, path: string, isError = false) =>
      emit("tool_result", {
        toolCallId: path,
        toolName,
        input: { path },
        content: [{ type: "text", text: "contents" }],
        isError,
      }) as Promise<{ content?: unknown[] } | undefined>,
    bash: (command: string, isError = false) =>
      emit("tool_result", {
        toolCallId: command,
        toolName: "bash",
        input: { command },
        content: [{ type: "text", text: "output" }],
        isError,
      }) as Promise<{ content?: unknown[] } | undefined>,
    emit,
  };
}

/** What a matching read of `src/**\/*.ts` attaches. */
function tsSentinel(): string {
  const path = join(rulesDir, "ts.md");
  return (
    `<!-- pi-rules: ${JSON.stringify([path])} -->\n` +
    `<project_instructions path="${path}" scope="matched: src/**/*.ts">\n` +
    "TypeScript rule.\n</project_instructions>\n"
  );
}

const withTsRule = () => ({
  content: [{}, { text: expect.stringContaining("TypeScript rule.") }],
});

let seq = 0;
function message(id: string, parentId: string | null, text: string) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(seq++).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 0,
    },
  } as SessionEntry;
}

function compaction(
  id: string,
  parentId: string,
  firstKeptEntryId: string,
  extra: object = {},
) {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp: new Date(seq++).toISOString(),
    summary: "summary",
    firstKeptEntryId,
    tokensBefore: 0,
    ...extra,
  } as SessionEntry;
}

describe("rules wiring", () => {
  it("silently appends only the unconditional rules to the system prompt, if any", async () => {
    const { start, notify, prompt } = wired();
    await start();
    expect(notify).not.toHaveBeenCalled();
    // The exact rendering is render.test.ts's; here, what reaches the prompt.
    const appended = prompt("BASE")?.systemPrompt ?? "";
    expect(appended.startsWith("BASE\n\n<project_rules>")).toBe(true);
    expect(appended).toContain("Always rule.");
    expect(appended).not.toContain("TypeScript rule.");

    await rm(join(rulesDir, "always.md"));
    const bare = wired();
    await bare.start();
    expect(bare.prompt("BASE")).toBeUndefined();
  });

  it("attaches a scoped rule to the first matching read, and only once", async () => {
    const { start, result } = wired();
    await start();

    expect(await result("read", "src/a.ts")).toEqual({
      content: [
        { type: "text", text: "contents" },
        { type: "text", text: tsSentinel() },
      ],
    });
    expect(await result("read", "src/b.ts")).toBeUndefined();
    expect(await result("edit", join(repo, "src", "a.ts"))).toBeUndefined();
  });

  it("says in the chat which rule it attached, once", async () => {
    const { start, result, appendEntry } = wired();
    await start();
    await result("read", "README.md");
    expect(appendEntry).not.toHaveBeenCalled();
    await result("read", "src/a.ts");
    await result("read", "src/b.ts");
    expect(appendEntry.mock.calls).toEqual([
      ["rules:notice", { level: "info", text: "ts.md · src/**/*.ts" }],
    ]);
  });

  it("draws the rules that came in at once as one row, with a line for each once it is opened", () => {
    const register = vi.fn();
    registerRulesRenderer({ registerEntryRenderer: register });
    const [type, render] = register.mock.calls[0] ?? [];
    expect(type).toBe("rules:notice");
    const rows = (text: string, expanded = false) =>
      render({ data: { level: "info", text } }, { expanded }, theme).render(80);
    const one = "testing.md · tests/**/*.ts";
    expect(rows(one)).toEqual([` Rule     ${one}`]);
    expect(rows(`${one}\nts.md · src/**/*.ts`)).toEqual([
      " Rule     2 rules · testing.md, ts.md",
    ]);
    expect(rows(`${one}\nts.md · src/**/*.ts`, true)).toEqual([
      " Rule     2 rules",
      `          ${one}`,
      "          ts.md · src/**/*.ts",
    ]);
  });

  it("attaches once across interleaved sibling calls", async () => {
    const { start, result } = wired();
    await start();

    const results = await Promise.all([
      result("read", "src/a.ts"),
      result("read", "@src/b.ts"),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("triggers on write, for a file that did not exist before", async () => {
    const { start, result } = wired();
    await start();
    expect(await result("write", "docs/new/guide.md")).toMatchObject({
      content: [{}, { text: expect.stringContaining("Docs rule.") }],
    });
  });

  it("leaves errors, non-matching paths, and other tools alone", async () => {
    const { start, result } = wired();
    await start();
    expect(await result("read", "src/a.ts", true)).toBeUndefined();
    expect(await result("read", "README.md")).toBeUndefined();
    expect(await result("read", join(dir, "src", "a.ts"))).toBeUndefined();
    expect(await result("grep", "src/a.ts")).toBeUndefined();
    expect(await result("read", "src/a.ts")).toMatchObject(withTsRule());
  });

  it("attaches a scoped rule to a bash command that names a matching file", async () => {
    const { start, bash } = wired();
    await start();
    expect(await bash("ls src && cat README.md")).toBeUndefined();
    expect(await bash("sed -n 1,40p src/a.ts")).toEqual({
      content: [
        { type: "text", text: "output" },
        { type: "text", text: tsSentinel() },
      ],
    });
    expect(await bash("cat src/b.ts")).toBeUndefined();

    // It follows cd, and attaches even when the command failed.
    const failed = wired();
    await failed.start();
    expect(
      await failed.bash("cd src && sed -i 's/x/y/' a.ts && false", true),
    ).toMatchObject(withTsRule());
  });

  it("attaches every rule a bash command's files match, each once", async () => {
    const { start, bash } = wired();
    await start();
    await file(join(repo, "docs", "guide.md"), "");

    const sentinel = `<!-- pi-rules: ${JSON.stringify([join(rulesDir, "docs.md"), join(rulesDir, "ts.md")])} -->\n`;
    expect(await bash("cat src/a.ts docs/guide.md src/b.ts")).toMatchObject({
      content: [{}, { text: expect.stringContaining(sentinel) }],
    });
  });

  it("does not re-inject a rule the session context already carries", async () => {
    const { start, result } = wired([message("1", null, tsSentinel())]);
    await start();
    expect(await result("read", "src/a.ts")).toBeUndefined();
  });

  it("does not count entries a compaction summarised away", async () => {
    const { start, result } = wired([
      message("1", null, tsSentinel()),
      message("2", "1", "later"),
      compaction("3", "2", "2"),
    ]);
    await start();
    expect(await result("read", "src/a.ts")).toMatchObject(withTsRule());
  });

  it("counts the entries a compaction kept and its retained tail", async () => {
    const kept = wired([
      message("1", null, tsSentinel()),
      compaction("2", "1", "1"),
    ]);
    await kept.start();
    expect(await kept.result("read", "src/a.ts")).toBeUndefined();

    const tail = wired([
      message("1", null, "earlier"),
      compaction("2", "1", "1", {
        retainedTail: [
          {
            role: "toolResult",
            content: [{ type: "text", text: tsSentinel() }],
          },
        ],
      }),
    ]);
    await tail.start();
    expect(await tail.result("read", "src/a.ts")).toBeUndefined();
  });

  it("re-enables a compacted-away rule on session_compact", async () => {
    const before = [message("1", null, tsSentinel()), message("2", "1", "x")];
    const { start, result, setEntries, emit } = wired(before);
    await start();
    expect(await result("read", "src/a.ts")).toBeUndefined();

    setEntries([...before, compaction("3", "2", "2")]);
    await emit("session_compact", { reason: "manual" });

    expect(await result("read", "src/a.ts")).toMatchObject(withTsRule());
  });

  it("re-enables a rule on a branch the model never saw it on", async () => {
    const { start, result, setEntries, emit } = wired();
    await start();
    expect(await result("read", "src/a.ts")).toMatchObject(withTsRule());

    setEntries([message("1", null, "another branch")]);
    await emit("session_tree");

    expect(await result("read", "src/a.ts")).toMatchObject(withTsRule());
  });

  it("falls back to cwd outside git", async () => {
    const { start, prompt, notify } = wired([], null);
    await start();
    expect(notify).not.toHaveBeenCalled();
    expect(prompt("base")?.systemPrompt).toContain("Always rule.");
  });
});
