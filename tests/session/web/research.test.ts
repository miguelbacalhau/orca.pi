import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { webResearchAgent } from "../../../src/agents/web-research.ts";
import {
  listRecordings,
  type SubagentHandle,
  type SubagentResult,
} from "../../../src/core/subagents/api.ts";
import { logRoot, refreshLogRoot } from "../../../src/session/agents/api.ts";
import { DATA_NOTE } from "../../../src/session/web/render.ts";
import {
  ANSWER_LIMIT,
  countLinks,
  FAILURE_LIMIT,
  QUESTION_LIMIT,
  type WebDeps,
  type WebDetails,
  webResearch,
} from "../../../src/session/web/research.ts";
import { spawnScripted } from "../../core/subagents/fixtures/children.ts";
import {
  type ConventionalRepo,
  createConventionalRepo,
  exec,
} from "../../core/worktree/fixture.ts";

// One repository for the file: only its log root is used, and one test records there.
let repo: ConventionalRepo;
beforeAll(async () => {
  repo = createConventionalRepo();
  await refreshLogRoot(exec, repo.root);
});
afterAll(() => repo.cleanup());

const tmpdir = process.env.TMPDIR;
afterEach(() => {
  vi.useRealTimers();
  if (tmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = tmpdir;
});

/** A session there, with its log root as a start leaves it. */
function session() {
  const ctx = {
    cwd: repo.root,
    model: { provider: "openai", id: "gpt" },
    thinkingLevel: "high",
    sessionManager: { getSessionId: () => "pi-1" },
  } as unknown as ExtensionContext;
  return { repo, ctx };
}

type Spawned = Parameters<WebDeps["spawn"]>;

/** An agent that answers when the test says so, and counts its kills. */
function agent() {
  const settled = Promise.withResolvers<SubagentResult>();
  const spawned: Spawned[] = [];
  const kill = vi.fn(() =>
    settled.resolve({
      status: "aborted",
      output: "",
      exitCode: null,
      abortReason: "owner",
    }),
  );
  const handle: SubagentHandle = {
    id: "a1",
    sessionFile: "/logs/a1.jsonl",
    wait: () => settled.promise,
    kill,
  };
  const spawn: WebDeps["spawn"] = (...args) => {
    spawned.push(args);
    return handle;
  };
  const answer = (output: string) =>
    settled.resolve({ status: "completed", output, exitCode: 0 });
  const fail = (result: Partial<SubagentResult>) =>
    settled.resolve({
      status: "failed",
      output: "",
      exitCode: 1,
      ...result,
    } as SubagentResult);
  return { spawn, spawned, kill, answer, fail };
}

const follow: WebDeps["follow"] = () => () => {};

function ask(
  deps: Partial<WebDeps>,
  ctx: ExtensionContext,
  question = "Which version of Node.js is the current LTS?",
  signal?: AbortSignal,
) {
  const { tool, calls } = webResearch(exec as unknown as ExtensionAPI, {
    follow,
    ...deps,
  });
  const stop = () => calls.stop();
  const updates: WebDetails[] = [];
  const result = tool.execute(
    "call-1",
    { title: "A look", question },
    signal,
    (update) => updates.push(update.details),
    ctx as Parameters<typeof tool.execute>[4],
  );
  return { result, updates, stop };
}

describe("web_research", () => {
  it("asks an agent that has the web and nothing else, outside the repository, and returns its answer as data", async () => {
    const { ctx, repo } = session();
    const one = agent();
    const { result } = ask({ spawn: one.spawn }, ctx);
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    const [parent, definition, opts] = one.spawned[0] as Spawned;
    expect(definition).toBe(webResearchAgent);
    expect(parent).toMatchObject({ cwd: repo.root, sessionId: "pi-1" });
    expect(opts).toMatchObject({
      harness: "claude",
      web: true,
      reportsFailure: true,
      unowned: true,
    });
    // The agent's own grants stand: none. Nor does a row or the session say its model.
    expect(opts).not.toHaveProperty("tools");
    expect(opts).not.toHaveProperty("model");
    expect(opts.prompt).toContain("Which version of Node.js");
    // An empty directory of its own, gone with the answer.
    const cwd = opts.cwd as string;
    expect(cwd.startsWith(fs.realpathSync(repo.root))).toBe(false);
    expect(fs.readdirSync(cwd)).toEqual([]);

    one.answer(
      "\nNode.js 24 is the LTS.\n\nSources:\n- Releases: https://nodejs.org/en/about/previous-releases\n- https://github.com/nodejs/Release\n",
    );
    const output = await result;
    expect(output.content).toEqual([
      {
        type: "text",
        text: `${DATA_NOTE}\n\nNode.js 24 is the LTS.\n\nSources:\n- Releases: https://nodejs.org/en/about/previous-releases\n- https://github.com/nodejs/Release`,
      },
    ]);
    expect(output.details).toEqual({ links: 2 });
    expect(fs.existsSync(cwd)).toBe(false);
  });

  it("is recorded and listed as any agent of the session", async () => {
    const { ctx, repo } = session();
    const { result } = ask(
      {
        spawn: (parent, definition, opts) => ({
          ...spawnScripted(parent, definition, opts, {
            output: "An answer. https://example.org/a",
          }),
          kill: () => {},
        }),
      },
      ctx,
    );
    expect((await result).details).toEqual({ links: 1 });
    const root = logRoot();
    // Beside Pi's sessions, as every recording of the session is.
    expect(root?.startsWith(fs.realpathSync(repo.root))).toBe(false);
    expect(listRecordings(root as string)).toMatchObject([
      {
        name: "web-research",
        harness: "claude",
        model: "claude-sonnet-5-6",
        status: "completed",
      },
    ]);
  });

  it("starts nothing where its directory would lie in a checkout", async () => {
    const { ctx, repo } = session();
    const one = agent();
    process.env.TMPDIR = repo.root;
    const { result } = ask({ spawn: one.spawn }, ctx);
    await expect(result).rejects.toThrow(
      /^Web research needs a temporary directory outside every Git checkout, and .* is inside .*\. Set TMPDIR to one that is, then start Pi again\.$/,
    );
    expect(one.spawned).toEqual([]);
    expect(
      fs.readdirSync(repo.root).filter((name) => name.startsWith("orca-web-")),
    ).toEqual([]);
  });

  it.each([
    'the claude harness is unavailable: "claude" is not on PATH',
    "Not logged in · Please run /login",
  ])(
    "reports the failure the harness gave, and what Claude Code needs: %s",
    async (said) => {
      const { ctx } = session();
      const one = agent();
      const { result } = ask({ spawn: one.spawn }, ctx);
      await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
      one.fail({ errorMessage: said });
      await expect(result).rejects.toThrow(
        `Web research failed: ${said}\nWeb research runs on Claude Code: \`claude\` must be installed and signed in. To sign in, run \`claude\` in a terminal, then ask again: Pi's /login is another login.`,
      );
    },
  );

  it("bounds what Claude Code said of a failure", async () => {
    const { ctx } = session();
    const one = agent();
    const { result } = ask({ spawn: one.spawn }, ctx);
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    one.fail({ errorMessage: "e".repeat(FAILURE_LIMIT * 3) });
    const error: Error = await result.then(
      () => new Error("it passed"),
      (thrown) => thrown,
    );
    expect(error.message).toMatch(
      /^Web research failed: e+\n… \[truncated, \d+ KB total\]\nWeb research runs on Claude Code:/,
    );
    expect(error.message.length).toBeLessThan(FAILURE_LIMIT + 300);
  });

  it("blames no login for an outage", async () => {
    const { ctx } = session();
    const one = agent();
    const { result } = ask({ spawn: one.spawn }, ctx);
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    one.fail({ errorMessage: "API Error: 529 Overloaded", outage: "certain" });
    await expect(result).rejects.toThrow(
      /^Web research failed: API Error: 529 Overloaded$/,
    );
  });

  it("stops its agent when the call is cancelled", async () => {
    const { ctx } = session();
    const one = agent();
    const controller = new AbortController();
    const { result } = ask(
      { spawn: one.spawn },
      ctx,
      "A question",
      controller.signal,
    );
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    controller.abort();
    await expect(result).rejects.toThrow("Web research was cancelled.");
    expect(one.kill).toHaveBeenCalledTimes(1);
    // The directory goes however the call ends.
    expect(fs.existsSync(one.spawned[0]?.[2].cwd as string)).toBe(false);
  });

  it("starts nothing for a question of blanks", async () => {
    const { ctx } = session();
    const one = agent();
    const { result } = ask({ spawn: one.spawn }, ctx, " \n\t");
    await expect(result).rejects.toThrow("Web research needs a question.");
    expect(one.spawned).toEqual([]);
  });

  it("starts nothing for a call that was cancelled before it began", async () => {
    const { ctx } = session();
    const one = agent();
    const { result } = ask(
      { spawn: one.spawn },
      ctx,
      "A question",
      AbortSignal.abort(),
    );
    await expect(result).rejects.toThrow();
    expect(one.spawned).toEqual([]);
  });

  it("stops an agent that outruns the time limit, and says so", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { ctx } = session();
    const one = agent();
    const { result } = ask({ spawn: one.spawn, timeLimitMs: 60_000 }, ctx);
    const failed = expect(result).rejects.toThrow(
      "Web research was stopped after 1m00s without an answer. Ask a narrower question.",
    );
    await vi.advanceTimersByTimeAsync(59_999);
    expect(one.spawned).toHaveLength(1);
    expect(one.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(one.kill).toHaveBeenCalledTimes(1);
    await failed;
  });

  it("stops what still runs as the session ends", async () => {
    const { ctx } = session();
    const one = agent();
    const { result, stop } = ask({ spawn: one.spawn }, ctx);
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    stop();
    await expect(result).rejects.toThrow("Web research was cancelled.");
    // Nothing is left to stop once it settled.
    stop();
    expect(one.kill).toHaveBeenCalledTimes(1);
  });

  it("hides no failure to stop its agent behind a cancellation: the agent may still run", async () => {
    const { ctx } = session();
    const settled = Promise.withResolvers<SubagentResult>();
    const spawned = vi.fn();
    const controller = new AbortController();
    const { result } = ask(
      {
        spawn: () => {
          spawned();
          return {
            id: "a1",
            sessionFile: "/logs/a1.jsonl",
            wait: () => settled.promise,
            // The runner could not end it, and says so.
            kill: () =>
              settled.resolve({
                status: "failed",
                output: "",
                exitCode: null,
                errorMessage: "process group 41 survived SIGKILL",
                outage: "certain",
              }),
          };
        },
      },
      ctx,
      "A question",
      controller.signal,
    );
    await vi.waitFor(() => expect(spawned).toHaveBeenCalled());
    controller.abort();
    await expect(result).rejects.toThrow(
      "Web research failed: process group 41 survived SIGKILL",
    );
  });

  it("starts nothing once the session ended, and leaves no directory behind", async () => {
    const { ctx } = session();
    const one = agent();
    const { tool, calls } = webResearch(exec as unknown as ExtensionAPI, {
      follow,
      spawn: one.spawn,
    });
    await calls.stop();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orca-test-"));
    process.env.TMPDIR = tmp;
    await expect(
      tool.execute(
        "call-1",
        { title: "A look", question: "A question" },
        undefined,
        undefined,
        ctx as Parameters<typeof tool.execute>[4],
      ),
    ).rejects.toThrow("Web research was cancelled.");
    expect(one.spawned).toEqual([]);
    expect(fs.readdirSync(tmp)).toEqual([]);
    fs.rmSync(tmp, { recursive: true });
  });

  it("tells the row what the agent does, until it answered", async () => {
    const { ctx } = session();
    const one = agent();
    let tell: (activity: string) => void = () => {};
    const unfollow = vi.fn();
    const { result, updates } = ask(
      {
        spawn: one.spawn,
        follow: (sessionId, id, listener) => {
          expect([sessionId, id]).toEqual(["pi-1", "a1"]);
          tell = listener;
          return unfollow;
        },
      },
      ctx,
    );
    await vi.waitFor(() => expect(one.spawned).toHaveLength(1));
    tell("WebSearch node lts");
    tell("WebFetch https://nodejs.org");
    expect(updates).toEqual([
      { activity: "WebSearch node lts" },
      { activity: "WebFetch https://nodejs.org" },
    ]);
    expect(unfollow).not.toHaveBeenCalled();
    one.answer("Done.");
    await result;
    expect(unfollow).toHaveBeenCalledTimes(1);
  });

  it("bounds the answer, and takes an empty one for a failure", async () => {
    const { ctx } = session();
    const long = agent();
    const first = ask({ spawn: long.spawn }, ctx);
    await vi.waitFor(() => expect(long.spawned).toHaveLength(1));
    long.answer("x".repeat(ANSWER_LIMIT * 2));
    const [part] = (await first.result).content;
    const text = part?.type === "text" ? part.text : "";
    expect(text.length).toBeLessThanOrEqual(
      DATA_NOTE.length + 2 + ANSWER_LIMIT,
    );
    expect(text).toMatch(/\[truncated, \d+ KB total\]$/);

    const empty = agent();
    const second = ask({ spawn: empty.spawn }, ctx);
    await vi.waitFor(() => expect(empty.spawned).toHaveLength(1));
    empty.answer(" \n");
    await expect(second.result).rejects.toThrow(
      "Web research ended without an answer.",
    );
  });

  it("takes one bounded question and nothing else", () => {
    const { tool } = webResearch(exec as unknown as ExtensionAPI);
    expect(tool.name).toBe("web_research");
    expect(tool.parameters).toMatchObject({
      additionalProperties: false,
      required: ["title", "question"],
      properties: { question: { minLength: 1, maxLength: QUESTION_LIMIT } },
    });
  });
});

describe("countLinks", () => {
  it("counts each linked page once", () => {
    expect(
      countLinks(
        "See [the docs](https://a.example/x) and https://a.example/x, or <http://b.example/y>.",
      ),
    ).toBe(2);
    expect(countLinks("Nothing was found.")).toBe(0);
  });

  it("takes a bracket for the link's own when the link opened it", () => {
    expect(
      countLinks(
        "[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)), not (https://en.wikipedia.org/wiki/Mercury_(element)).",
      ),
    ).toBe(2);
  });

  it("takes little time for a link that ends in a long run of marks", () => {
    const marks = `https://a.example/x${".".repeat(4000)}${")".repeat(4000)}`;
    const began = performance.now();
    expect(countLinks(`${marks} ${marks}!`)).toBe(1);
    expect(performance.now() - began).toBeLessThan(1000);
  });
});
