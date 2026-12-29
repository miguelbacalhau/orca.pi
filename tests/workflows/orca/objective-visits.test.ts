import * as fs from "node:fs";
import * as path from "node:path";
import {
  type ExtensionContext,
  initTheme,
  type Theme,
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
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  currentRoom,
  dispatch,
  enterRoom,
  leaveRoom,
  type ModeContext,
  type Room,
  registerSlashAlias,
} from "../../../src/core/modal/api.ts";
import { holdHubUI } from "../../../src/core/modal/held.ts";
import {
  attachPickHost,
  createPickMode,
  detachPickHost,
  pick,
} from "../../../src/core/modal/pick.ts";
import { registerMode } from "../../../src/core/modal/registry.ts";
import {
  attachRoomHost,
  detachRoomHost,
  inRoom,
  keyPressed,
  targetOf,
} from "../../../src/core/modal/room.ts";
import {
  followNotifications,
  notificationStatus,
  notifications,
  refreshNotifications,
} from "../../../src/core/notifications/api.ts";
import type { OpenQuestion, RpcRecord } from "../../../src/core/rpc/api.ts";
import { postDraft } from "../../../src/session/github/draft.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import type { Beside } from "../../../src/workflows/orca/objective-child.ts";
import {
  type HostEvent,
  type Notes,
  type ObjectiveHost,
  type ObjectiveSession,
  objectiveHost,
  type Reply,
  type SessionState,
  unreadOf,
  type Work,
} from "../../../src/workflows/orca/objective-host.ts";
import {
  assertHeld,
  sessionLock,
} from "../../../src/workflows/orca/objective-owner.ts";
import type { ChatQuestion } from "../../../src/workflows/orca/objective-questions.ts";
import {
  endSpike,
  executorLock,
  journal,
  loadObjective,
  loadSpikes,
  objectiveDir,
  objectiveKeys,
  planningLock,
  startSpike,
  updatePhase,
} from "../../../src/workflows/orca/objective-store.ts";
import {
  followObjectives,
  needsOf,
  objectiveStanding,
  standingReply,
} from "../../../src/workflows/orca/objective-view.ts";
import {
  PROBLEM,
  retire,
  saidProblems,
  type VisitDeps,
  Visits,
} from "../../../src/workflows/orca/objective-visits.ts";
import { loadedObjective } from "../../../src/workflows/orca/selection.ts";
import { standingText } from "../../../src/workflows/orca/status.ts";
import { startPi } from "../../session/fixture.ts";
import {
  alive,
  ENTRY,
  type HostFixture,
  hostFixture,
  PI,
  plansForGood,
} from "./host-fixture.ts";

const theme = new Proxy({} as Theme, {
  get: (_target, name) =>
    name === "fg" || name === "bg"
      ? (_color: string, text: string) => text
      : (text: string) => text,
});
const mode = createPickMode();
const modeContext = { requestRender() {}, passthrough() {} } as never;

let f: HostFixture;
/** Two objectives, by key. */
let a: string;
let b: string;
beforeAll(async () => {
  initTheme("dark");
  registerMode(mode);
  f = await hostFixture();
  a = await f.objective("Stream the export");
  b = await f.objective("Sort the list");
});
afterAll(() => f.cleanup());

const picks = { open: () => true, close() {}, requestRender() {} };
let visits: Visits | undefined;
afterEach(() => {
  visits?.close();
  visits = undefined;
  leaveRoom();
  detachPickHost(picks, true);
});

/** What the hub's terminal is told, beside the room. */
function terminal() {
  const told: string[] = [];
  const input = vi.fn(async (): Promise<string | undefined> => "typed");
  const ctx = {
    cwd: f.bare.main,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: {
      theme,
      notify: (text: string) => told.push(text),
      setStatus: () => {},
      input,
      editor: input,
    },
  } as unknown as ExtensionContext;
  holdHubUI(ctx.ui);
  attachPickHost(picks);
  // What the footer says of what waits, as the list has it now.
  return { ctx, told, input, waiting: notificationStatus };
}

/** A hosted session as a hub sees it, without a process. */
class FakeSession {
  state: SessionState = { name: "launching" };
  questions: OpenQuestion[] = [];
  asked: ChatQuestion[] = [];
  readonly repo = f.repo;
  /** What reached it. */
  readonly calls: string[] = [];
  refuse: string | undefined;
  readonly statuses = new Map<string, string>();
  beside: Beside[] = [];
  queued: string[] = [];
  reply: Reply | undefined;
  ending: Reply | undefined;
  busy = false;
  /** What it does, as a hub hears of it. */
  work: Work[] = [];
  handing = false;
  /** What it says of itself when asked. */
  says = { running: false, compacting: false, pending: 0 };
  stopped = false;
  owned: { from?: string; to?: string } = { from: new Date().toISOString() };
  constructor(
    readonly key: string,
    /** Which launch of its objective it is, */
    readonly generation = 1,
    /** and what is noted of that, which every launch of it shares. */
    readonly notes: Notes = {
      news: [],
      told: 0,
      unread: [],
      questions: new Set(),
      build: "",
      ended: 0,
    },
  ) {}
  get over() {
    return this.state.name === "failed" || this.state.name === "exited";
  }
  get up() {
    return this.state.name === "provisioning" || this.state.name === "ready";
  }
  get settingUp() {
    return this.state.name === "provisioning";
  }
  private async took<T>(call: string, result: T): Promise<T> {
    this.calls.push(call);
    if (this.refuse) throw new Error(this.refuse);
    return result;
  }
  fromUser = (text: string, how?: string, question?: string) =>
    this.took(
      `${how ?? "prompt"}${question ? ` with ${question}` : ""}: ${text}`,
      "handled",
    );
  control = (type: string, options: object = {}) =>
    type === "get_commands"
      ? Promise.resolve({
          commands: [{ name: "obj" }, { name: "git" }, { name: "orca" }],
        })
      : this.took(
          `${type} ${JSON.stringify(options)}`,
          type === "clear_queue" ? { steering: ["s"], followUp: ["f"] } : {},
        );
  abort = () => this.took("abort", { steering: [], followUp: [] });
  answer = (request: string, value: unknown) => {
    this.calls.push(`answer ${request} ${value}`);
    this.questions = this.questions.filter((q) => q.request !== request);
    return true;
  };
  /** The entries of its conversation. */
  readonly said: Record<string, unknown>[] = [];
  entries = async (since?: string) => ({
    entries: this.said.slice(this.said.findIndex((e) => e.id === since) + 1),
    leafId: (this.said.at(-1)?.id as string | undefined) ?? null,
  });
  facts = async () => this.says;
}

/** A host of fakes: `sessions` is what runs, `change` what a child would do. */
function fakeHost() {
  const sessions = new Map<string, FakeSession>();
  let listener: ((event: HostEvent) => void) | undefined;
  const tell = (session: FakeSession, event: object) =>
    listener?.({ session, ...event } as unknown as HostEvent);
  const host = {
    inputs: new Map(),
    visiting: undefined,
    listen: (next: typeof listener) => {
      listener = next;
    },
    all: () => [...sessions.values()],
    get: (_repo: unknown, key: string) => sessions.get(key),
    open: ({ key }: { key: string }) => {
      const last = sessions.get(key);
      if (last && !last.over) return last;
      const session = last
        ? new FakeSession(key, last.generation + 1, last.notes)
        : new FakeSession(key);
      sessions.set(key, session);
      return session;
    },
    // As the real one: the last is stopped, and another is launched.
    renew: (request: { key: string }, worktree: string) => {
      const last = sessions.get(request.key) as FakeSession;
      renewed.push(worktree);
      last.stopped = true;
      last.state = { name: "exited", reason: "Stopped" };
      const next = host.open(request as never);
      tell(last, { type: "state" });
      return next;
    },
  } as unknown as ObjectiveHost;
  /** The worktrees a new conversation was made for. */
  const renewed: string[] = [];
  return {
    host,
    renewed,
    /** What a session that is no longer the objective's says. */
    tell,
    session: (key: string) => sessions.get(key) as FakeSession,
    change(key: string, state: SessionState) {
      const session = sessions.get(key) as FakeSession;
      session.state = state;
      tell(session, { type: "state" });
    },
    /** It says something. */
    say(key: string, record: RpcRecord) {
      tell(sessions.get(key) as FakeSession, { type: "record", record });
    },
    /** It does something else now. */
    act(key: string, over: Partial<FakeSession> = {}) {
      const session = sessions.get(key) as FakeSession;
      Object.assign(session, over);
      tell(session, { type: "activity" });
    },
    ask(key: string, ...questions: OpenQuestion[]) {
      const session = sessions.get(key) as FakeSession;
      session.questions = questions;
      tell(session, { type: "questions" });
    },
  };
}

const select = (request: string, title: string): OpenQuestion => ({
  request,
  method: "select",
  question: {
    id: request,
    kind: "pick",
    title,
    choices: [
      { label: "Now", description: "at once" },
      { label: "Later", description: "leaves it" },
    ],
    default: "Later",
  },
  record: { type: "extension_ui_request" },
});

const room = () => currentRoom() as Room;
const screen = () => room().render(100, 24, theme).join("\n");
const choose = (...keys: string[]) => {
  for (const key of keys) mode.handleInput?.(key, modeContext);
};
/** The question on screen, past the time it takes no answer. */
const asked = () => mode.render?.(90, theme).join("\n") ?? "";
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

function start(deps: Partial<VisitDeps> = {}) {
  const t = terminal();
  const fake = fakeHost();
  /** What the hub was called to do. */
  const obj = vi.fn(async (_args: string) => {});
  const orca = vi.fn((_args: string) => {});
  const health = vi.fn((_args: string) => {});
  visits = new Visits({
    ctx: t.ctx,
    repo: () => f.repo,
    host: fake.host,
    obj,
    archive: async () => true,
    orca,
    health,
    ...deps,
  });
  return { ...t, ...fake, obj, orca, health, visits };
}
/** In objective `key`, whose session is ready. */
async function inside(h: ReturnType<typeof start>, key: string) {
  h.visits.enter(f.repo, key);
  await settled();
  h.change(key, { name: "ready" });
  await settled();
}

describe("an archive that a session asks for", () => {
  const status = (statusText?: string) => ({
    type: "extension_ui_request",
    method: "setStatus",
    statusKey: "orca.pi/archive",
    ...(statusText === undefined ? {} : { statusText }),
  });

  it("is done once, given up when it is taken back, and left to the next hub where this one ended", async () => {
    const calls: { signal: AbortSignal; end(archived: boolean): void }[] = [];
    const archive = vi.fn(
      (_repo: unknown, _key: string, signal: AbortSignal) =>
        new Promise<boolean>((end) => {
          calls.push({ signal, end });
        }),
    );
    const h = start({ archive });
    await inside(h, a);
    const { statuses } = h.session(a);
    /** As the host does: it keeps the status, then passes the record on. */
    const say = (text?: string) => {
      if (text === undefined) statuses.delete("orca.pi/archive");
      else statuses.set("orca.pi/archive", text);
      h.say(a, status(text));
    };
    say("asked");
    h.say(a, { type: "agent_settled" });
    expect(archive).toHaveBeenCalledOnce();
    expect(archive.mock.calls[0]?.slice(0, 2)).toEqual([f.repo, a]);
    // It is no word for the footer.
    expect([...(room().statuses ?? [])].join()).not.toContain("asked");
    say();
    expect(calls[0]?.signal.aborted).toBe(true);
    // What the user sends stops it at the key, and one asked for meanwhile.
    calls[0]?.end(false);
    await settled();
    say("asked");
    const session = h.session(a);
    const sent = Promise.withResolvers<string>();
    const { fromUser } = session;
    session.fromUser = () => sent.promise;
    void room().send("keep it, see @shot.png", "prompt");
    expect(calls[1]?.signal.aborted).toBe(true);
    calls[1]?.end(false);
    await settled();
    say("asked");
    expect(statuses.has("orca.pi/archive")).toBe(false);
    sent.resolve("handled");
    await settled();
    session.fromUser = fromUser;
    expect(archive).toHaveBeenCalledTimes(2);
    say("asked");
    say();
    // Asked for again before that was given up, then cut off by a reload.
    say("asked");
    expect(archive).toHaveBeenCalledTimes(3);
    calls[2]?.end(false);
    await settled();
    expect(archive).toHaveBeenCalledTimes(4);
    h.visits.close();
    // Nobody here would hear of it being taken back any more.
    expect(calls[3]?.signal.aborted).toBe(true);
    calls[3]?.end(false);
    await settled();
    expect(statuses.has("orca.pi/archive")).toBe(true);
  });
});

describe("an objective the user is in", () => {
  it("launches it, says how it stands, and sends nothing of its own", async () => {
    const h = start();
    h.visits.enter(f.repo, a);
    await settled();
    expect(screen()).toContain("Stream the export · starting");
    expect(screen()).not.toContain("back to the hub");
    expect(screen()).toContain("Starting the session…");
    expect(room().send("early", "prompt")).toEqual({
      refused: expect.stringContaining("still starting"),
    });
    h.change(a, { name: "owned" });
    h.change(a, { name: "provisioning" });
    expect(screen()).toContain("still being set up");
    // What its model is told is not what the room says.
    h.change(a, {
      name: "ready",
      warning: "Provisioning: FAILED (rc 3) — no bun",
      says: "The setup script failed in orca-stream-export (exit code 3).\nIts last output:\n  no bun",
    });
    expect(h.session(a).calls).toEqual([]);
    expect(screen()).toContain("· waits for a prompt");
    expect(screen()).toMatch(
      /The setup script failed in orca-stream-export \(exit code 3\)\.\s*\n\s*Its last output:\s*\n\s+no bun/,
    );
    expect(screen()).not.toContain("FAILED (rc 3)");
    expect(h.told).toEqual([]);
    // A long one keeps to a few rows, and the conversation keeps its own.
    const other = start();
    other.visits.enter(f.repo, b);
    await settled();
    other.change(b, { name: "owned" });
    other.change(b, {
      name: "ready",
      says: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
    });
    const rows = room().render(100, 12, theme);
    expect(rows).toHaveLength(12);
    expect(rows.slice(-4).map((row) => row.trim())).toEqual([
      "line 1",
      "line 2",
      "line 3",
      "… the whole warning is in the conversation above",
    ]);
  });

  it("says on its first row that the hub waits, however narrow it is", async () => {
    const h = start();
    await inside(h, a);
    const row = (width: number) => room().render(width, 24, theme)[1];
    expect(row(30)).toBe(" waits for a prompt");
    const answered = new AbortController();
    void pick(h.ctx, {
      title: "Of the hub?",
      choices: [{ label: "Yes" }],
      signal: answered.signal,
    });
    expect(row(100)).toMatch(/Stream the export · .* ! the hub needs you$/);
    expect(row(30)).toContain("! the hub needs you");
    answered.abort();
    expect(row(100)).not.toContain("the hub needs you");
  });

  it("decides for every kind of input where it goes", async () => {
    const h = start();
    await inside(h, a);
    const { calls } = h.session(a);
    const to = async (text: string, how: "prompt" | "followUp" = "prompt") => {
      calls.length = 0;
      const sent = await room().send(text, how);
      return sent ?? [...calls];
    };
    // The objective's session.
    expect(await to("hi")).toEqual(["steer: hi"]);
    expect(await to("then", "followUp")).toEqual(["followUp: then"]);
    expect(await to("/obj start")).toEqual(["prompt: /obj start"]);
    // Of /git the second word decides: a commit and a pull request are the
    // objective's, a worktree is the repository's.
    expect(await to("/git commit")).toEqual(["prompt: /git commit"]);
    expect(await to("/git pr create")).toEqual(["prompt: /git pr create"]);
    expect(await to("/git help")).toEqual(["prompt: /git help"]);
    for (const line of ["/git worktree", "/git  worktree add topic/x"])
      expect(await to(line), line).toEqual({
        refused:
          "/git worktree is about the repository, not this objective: esc goes to the hub, which runs it",
      });
    expect(await to("/compact keep it")).toEqual([
      'compact {"customInstructions":"keep it"}',
    ]);
    expect(await to("/model faux/other")).toEqual([
      'set_model {"provider":"faux","modelId":"other"}',
    ]);
    expect(await to("!ls")).toEqual([
      'bash {"command":"ls","excludeFromContext":false}',
    ]);
    await settled();
    expect(await to("!!ls")).toEqual([
      'bash {"command":"ls","excludeFromContext":true}',
    ]);
    // The hub, which moves between objectives or ends this one: it is called,
    // with what was read, and no line of it is Pi's to read again.
    for (const [line, args] of [
      ["/obj open b", "open b"],
      ["/obj new /my  idea", "new /my  idea"],
      ["/obj archive", "archive stream-export"],
      ["/obj close", "close stream-export"],
      // A flag alone still means the objective of this room.
      ["/obj close --stop", "close stream-export --stop"],
      ["/obj close --stop b", "close --stop b"],
      ["/obj close b", "close b"],
      ["/obj archive --undo b", "archive --undo b"],
    ] as const) {
      expect(await to(line), line).toEqual([]);
      expect(h.obj).toHaveBeenLastCalledWith(args);
    }
    h.obj.mockClear();
    const editor = {
      insert() {},
      requestRender() {},
      atRest: () => true,
      covered: () => false,
      busy: () => busy,
      reload: vi.fn(),
      quit() {},
      open: vi.fn((_name: string) => opens),
    };
    let opens = true;
    let busy: string | undefined = "A paste is on its way";
    attachRoomHost(editor);
    expect(room().send("/reload", "prompt")).toEqual({ refused: busy });
    expect(editor.reload).not.toHaveBeenCalled();
    busy = undefined;
    expect(await to("/reload")).toEqual([]);
    expect(editor.reload).toHaveBeenCalledOnce();
    // A view's command, typed bare, opens the view here as its key does,
    // and nothing is sent or run.
    for (const view of ["health", "obj", "git", "agents", "notifications"])
      expect(await to(`/${view}`), view).toEqual([]);
    expect(editor.open.mock.calls).toEqual([
      ["health"],
      ["obj"],
      ["git"],
      ["agents"],
      ["notifications"],
    ]);
    opens = false;
    expect(await to("/health")).toEqual({
      refused: "The health view cannot open over what is on screen now",
    });
    // Those two have no verbs.
    expect(await to("/agents stop")).toEqual({
      refused:
        "/agents takes no arguments: typed alone, it opens the agents view",
    });
    // Its help is the same line, said and not refused: nothing is put back.
    expect(await to("/agents help")).toEqual([]);
    expect(screen()).toContain(
      "/agents takes no arguments: typed alone, it opens the agents view",
    );
    expect(await to("/notifications all")).toEqual({
      refused:
        "/notifications takes no arguments: typed alone, it opens the notifications view",
    });
    expect([h.health.mock.calls, h.obj.mock.calls]).toEqual([[], []]);
    detachRoomHost(editor);
    // The settings are the repository's: the hub has them, asked from here.
    expect(await to("/orca config research fake/model")).toEqual([]);
    // So is what the user decides about a health item, which says nothing in the hub's chat.
    expect(await to("/health dismiss setup")).toEqual([]);
    expect(h.orca.mock.calls).toEqual([["config research fake/model"]]);
    expect(h.health.mock.calls).toEqual([["dismiss setup"]]);
    h.orca.mockClear();
    h.health.mockClear();
    // Neither, a fix least of all: its proposal and approval are in the hub.
    for (const line of [
      "/orca",
      "/orca init",
      "/health status",
      "/health setup",
      "/health fix H-20261225100000-ab12cd34",
      "/settings",
      "/model",
      "/nope",
      // Pi ends a name at a space only: to it these are no commands.
      "/obj\u00a0new private idea",
      "/obj\tnew private idea",
      "/obj\nnew private idea",
      "/",
      "/ obj new idea",
      "/Users/me/notes",
    ])
      expect(await to(line), line).toEqual({ refused: expect.any(String) });
    expect([
      calls,
      h.obj.mock.calls,
      h.orca.mock.calls,
      h.health.mock.calls,
    ]).toEqual([[], [], [], []]);
  });

  it("interrupts it, and takes back what was queued", async () => {
    const h = start();
    await inside(h, a);
    await expect(room().act("app.message.dequeue")).resolves.toBe("s\n\nf");
    // Nothing runs: there is nothing to interrupt.
    await room().act("app.interrupt");
    expect(h.session(a).calls).toEqual(["clear_queue {}"]);
    expect(room().act("app.model.select")).toBeUndefined();
  });

  it("keeps the conversation when its session ends, says why, and opens it again only when asked", async () => {
    const h = start();
    await inside(h, a);
    room().say("info", "Something said", false);
    h.change(a, { name: "exited", reason: "The session was killed" });
    expect(screen()).toContain("Something said");
    expect(screen()).toContain("The session ended: The session was killed");
    expect(screen()).toContain("/obj open stream-export opens it again");
    expect(screen()).toContain("· ended");
    expect(room().send("hi", "prompt")).toEqual({
      refused: expect.stringContaining("not running"),
    });
    expect(h.host.all()).toHaveLength(1);
    const before = h.session(a);
    await inside(h, a);
    expect(h.session(a)).not.toBe(before);
    expect(screen()).toContain("· waits for a prompt");
    // It is where the user is: the hub is not told as well.
    expect(h.told).toEqual([]);
  });

  it("starts a new session with /new, in the same room and an empty chat, and only while nothing would be cut off", async () => {
    const h = start();
    h.visits.enter(f.repo, a);
    const own = room();
    const fresh = () => room().send("/new", "prompt");
    // Not of one that is not up, nor of one that ended.
    expect(await fresh()).toEqual({
      refused: expect.stringContaining("still starting"),
    });
    h.change(a, { name: "ready" });
    await vi.waitFor(() => expect(screen()).toContain("waits for a prompt"));
    const first = h.session(a);
    first.said.push({
      type: "message",
      id: "m1",
      parentId: null,
      message: { role: "user", content: "An old question" },
    });
    h.say(a, { type: "message_end", message: { role: "user" } });
    room().say("info", "Something the hub said", true);
    await vi.waitFor(() => expect(screen()).toContain("An old question"));
    room().input.draft = "half a thought";

    // It takes no words, whatever runs: they go back to the input.
    expect(await room().send("/new and then this", "prompt")).toEqual({
      refused: expect.stringMatching(/^\/new takes no words: /),
    });
    // While the worktree is set up the session can be talked to, not ended.
    first.state = { name: "provisioning" };
    expect(await fresh()).toEqual({
      refused:
        "/new would cut off the setup of its worktree: wait until it is over, or stop it first",
    });
    first.state = { name: "ready" };
    // A refusal is seen from wherever the chat was scrolled to.
    for (let n = 2; n < 60; n++)
      first.said.push({
        type: "message",
        id: `m${n}`,
        parentId: `m${n - 1}`,
        message: { role: "user", content: `Line ${n}` },
      });
    h.say(a, { type: "message_end", message: { role: "user" } });
    await vi.waitFor(() => expect(screen()).toContain("Line 59"));
    room().scroll("start");
    expect(screen()).not.toContain("Line 59");
    const words = await room().send("/new now", "prompt");
    room().say("warning", (words as { refused: string }).refused, false);
    expect(screen()).toContain("/new takes no words");

    // Each thing that its end would cut off, in one line that names it.
    const turn: Work = { kind: "agent", what: "the turn it is in" };
    const build = acquireOwnership(executorLock(f.repo, a));
    const refusals: [Partial<FakeSession>, string][] = [
      [{}, "its build"],
      [{ work: [turn] }, "its build and the turn it is in"],
    ];
    for (const [over, what] of refusals) {
      Object.assign(first, over);
      expect(await fresh(), what).toEqual({
        refused: `/new would cut off ${what}: wait until it is over, or stop it first`,
      });
    }
    build.release();
    first.work = [];
    for (const [over, what] of [
      [{ work: [turn] }, "the turn it is in"],
      [
        { work: [{ kind: "compaction", what: "its compaction" }] },
        "its compaction",
      ],
      [{ work: [{ kind: "command", what: "/obj start" }] }, "/obj start"],
      [{ beside: [{ id: "p", what: "the planning" }] }, "the planning"],
      [
        {
          beside: [
            { id: "i", what: "an investigation" },
            { id: "s", what: "spike S1: Does it work?" },
            { id: "r", what: "the research" },
          ],
        },
        "an investigation and spike S1: Does it work? and the research",
      ],
      [
        { queued: ["Go on"] },
        "a message of the hub's that it has not read yet",
      ],
      [{ handing: true }, "what was just sent to it"],
      // What the hub has not heard of yet, the session says itself.
      [
        { says: { running: true, compacting: false, pending: 0 } },
        "the turn it is in",
      ],
      [
        { says: { running: false, compacting: false, pending: 1 } },
        "the turn it is in",
      ],
      [
        { says: { running: false, compacting: true, pending: 0 } },
        "its compaction",
      ],
    ] as [Partial<FakeSession>, string][]) {
      const before = { ...first };
      Object.assign(first, over);
      expect(await fresh(), what).toEqual({
        refused: `/new would cut off ${what}: wait until it is over, or stop it first`,
      });
      Object.assign(first, before);
    }
    expect(room().send("!sleep 600", "prompt")).toBeUndefined();
    expect(await fresh()).toEqual({
      refused: expect.stringContaining("/new would cut off !sleep 600"),
    });
    await vi.waitFor(() => expect(screen()).not.toContain("Running sleep"));
    expect([h.renewed, h.session(a), first.stopped]).toEqual([
      [],
      first,
      false,
    ]);
    expect(screen()).toContain("Line 59");

    // Nothing runs: the session is another, and the room is the same.
    expect(await fresh()).toBeUndefined();
    const next = h.session(a);
    expect(next).not.toBe(first);
    expect(h.renewed).toEqual([loadObjective(f.repo, a).worktree]);
    expect([first.stopped, room(), room().input.draft]).toEqual([
      true,
      own,
      "half a thought",
    ]);
    // Nothing of the old chat is drawn, its end and the hub's lines included.
    for (const gone of ["Line 59", "takes no words", "Something the", "ended"])
      expect(screen(), gone).not.toContain(gone);
    expect(screen()).toContain("Starting the session…");
    expect(room().send("hi", "prompt")).toEqual({
      refused: expect.stringContaining("still starting"),
    });
    // What the old session still says is none of this conversation.
    h.tell(first, {
      type: "record",
      record: { type: "agent_start" },
    });
    first.said.push({
      type: "message",
      id: "m2",
      parentId: "m1",
      message: { role: "user", content: "A late word" },
    });
    h.tell(first, { type: "activity" });
    next.said.push({
      type: "message",
      id: "n1",
      parentId: null,
      message: { role: "user", content: "A new question" },
    });
    h.change(a, { name: "ready" });
    await vi.waitFor(() => expect(screen()).toContain("A new question"));
    expect(screen()).not.toContain("A late word");
    expect(screen()).not.toContain("An old question");
    expect(screen()).toContain("· waits for a prompt");
    expect(await room().send("hi", "prompt")).toBeUndefined();
    expect([first.calls.includes("steer: hi"), next.calls]).toEqual([
      false,
      ["steer: hi"],
    ]);
    // The swap is no news, and nobody is called for it.
    expect(h.told).toEqual([]);
    expect(h.waiting()).toBeUndefined();
    leaveRoom();
    expect(h.told).toEqual([]);
    expect(h.waiting()).toBeUndefined();
  });

  it("launches nothing through a host from before an update, and goes on with what that runs", async () => {
    const fake = fakeHost();
    // As a reload leaves it: the object of the load before, without `renew`.
    const old = fake.host;
    (old as { renew?: unknown }).renew = undefined;
    const running = old.open({ key: b } as never) as unknown as FakeSession;
    running.state = { name: "ready" };
    const h = start({ host: old });
    h.visits.enter(f.repo, a);
    await vi.waitFor(() =>
      expect(screen()).toContain("The session did not start: Restart Pi first"),
    );
    expect(() => h.visits.run(f.repo, a)).toThrow("Restart Pi first");
    expect(old.all()).toEqual([running]);
    // The one that runs is gone into, talked to, and not replaced.
    h.visits.enter(f.repo, b);
    expect(h.visits.run(f.repo, b)).toBe(running);
    expect(await room().send("hi", "prompt")).toBeUndefined();
    expect(running.calls).toEqual(["steer: hi"]);
    expect(await room().send("/new", "prompt")).toEqual({
      refused: expect.stringContaining("Restart Pi first"),
    });
    expect([old.all(), running.stopped]).toEqual([[running], false]);
  });

  it("tells a failed launch, and how to try again", async () => {
    const h = start();
    h.visits.enter(f.repo, a);
    await settled();
    h.change(a, { name: "failed", reason: '"pi" is not on PATH' });
    expect(screen()).toContain(
      'The session did not start: "pi" is not on PATH',
    );
    expect(screen()).toContain("/obj open stream-export");
  });

  it("gives the footer the statuses of its session, and who else waits, over a reload too", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    h.session(b).statuses.set("orca", "working");
    h.ask(a, select("q1", "Of a?"));
    const said = [
      ["notifications", "! stream-export: Of a?"],
      ["orca", "working"],
    ];
    expect([...room().statuses]).toEqual(said);
    h.visits.close();
    visits = new Visits({
      ctx: h.ctx,
      repo: () => f.repo,
      host: h.host,
      obj: h.obj,
      archive: async () => true,
      orca: h.orca,
      health: h.health,
    });
    visits.resume();
    expect([...room().statuses]).toEqual(said);
    h.change(b, { name: "exited", reason: "Killed" });
    expect([...room().statuses]).toEqual(said.slice(0, 1));
  });

  it("gives the footer what its session runs: nothing until it said so, each change as it is read, and the last after its end", async () => {
    const h = start();
    h.visits.enter(f.repo, a);
    expect(room().runs).toBeUndefined();
    await inside(h, a);
    const session = h.session(a);
    const says = (runs: object) => {
      session.says = { ...session.says, ...runs };
    };
    says({ model: "room-model", context: { percent: 12.5, window: 200_000 } });
    h.say(a, { type: "session_info_changed" });
    await settled();
    expect(room().runs).toMatchObject({
      model: "room-model",
      context: { percent: 12.5 },
    });
    expect(room().runs?.thinking).toBeUndefined();
    says({ thinking: "high" });
    h.say(a, { type: "thinking_level_changed" });
    await settled();
    expect(room().runs?.thinking).toBe("high");
    h.change(a, { name: "exited", reason: "Killed" });
    await settled();
    expect(room().runs).toMatchObject({ model: "room-model" });
  });

  it("tells why its worktree could not be prepared, and launches nothing", async () => {
    const { worktree } = loadObjective(f.repo, a);
    fs.renameSync(worktree, `${worktree}.gone`);
    try {
      const h = start();
      h.visits.enter(f.repo, a, {
        prepare: async () => {
          throw new Error("no space left");
        },
      });
      await settled();
      expect(screen()).toContain("no space left");
      expect(h.host.all()).toEqual([]);
    } finally {
      fs.renameSync(`${worktree}.gone`, worktree);
    }
  });
});

describe("the questions of the objectives", () => {
  it("hands on which question of its chat the user had before them, with every message they send", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    /** It asks; whoever is in its room sees that once the conversation is read. */
    const asks = (id: string) => {
      const session = h.session(a);
      session.asked = [{ id, title: "Build plan 1?" }];
      session.said.push({
        type: "custom",
        id: `e-${id}`,
        parentId: session.said.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        customType: "orca:document",
        data: { title: "Plan", summary: `Plan of ${id}`, question: id },
      });
      h.say(a, { type: "entry_appended" });
      h.ask(a);
    };
    asks("p1");
    expect(h.waiting()).toBe("! stream-export: Build plan 1?");
    expect(
      standingText(objectiveStanding(f.repo, a, h.session(a) as never)),
    ).toContain("needs you: Build plan 1?");
    // It takes nothing over: no question comes up, and the other room is its own.
    expect(asked()).not.toContain("Build plan");
    expect(room().send("1", "prompt")).toBeInstanceOf(Promise);
    expect(h.session(b).calls).toEqual(["steer: 1"]);
    h.visits.enter(f.repo, a);
    const { calls } = h.session(a);
    /** Sent with what the room shows then, or `question`. */
    const to = async (
      text: string,
      how: "prompt" | "followUp" = "prompt",
      question = room().asking?.(),
    ) => {
      calls.length = 0;
      await room().send(text, how, question);
      return [...calls];
    };
    await vi.waitFor(() => expect(room().asking?.()).toBe("p1"));
    // Before the user only once its entry is among the rows the room drew.
    expect(room().drew?.()).toBe(false);
    room().render(90, 30, theme);
    expect(room().drew?.()).toBe(true);
    // Its plan and spec are there to read, from its records and not its chat:
    // those hold no plan that waits, so none is offered for what the chat says.
    expect(room().presents?.keys).toEqual({ p: "plan", s: "spec" });
    expect(room().presents?.byKey("s")).toMatchObject({ id: `spec:${a}` });
    expect(room().presents?.offered()).toBeUndefined();
    // While its model talks as well.
    h.act(a, { busy: true });
    expect(await to("go")).toEqual(["steer with p1: go"]);
    expect(await to("why P2?", "followUp")).toEqual([
      "followUp with p1: why P2?",
    ]);
    // A command of theirs too.
    expect(await to("/obj start")).toEqual(["prompt with p1: /obj start"]);
    // Another is asked already, but the user still has this one before them.
    asks("p2");
    expect(await to("go")).toEqual(["steer: go"]);
    await vi.waitFor(() => expect(room().asking?.()).toBe("p2"));
    // Nor is one sent with it that was sent before it came.
    expect(await to("go", "prompt", "p1")).toEqual(["steer: go"]);
    expect(await to("go")).toEqual(["steer with p2: go"]);
    // The draft of a pull request, which /git pr create put in its chat, is asked
    // the same way, beside the plan that still waits.
    const session = h.session(a);
    let entry: unknown;
    const draft = postDraft(
      {
        appendEntry: (_type: string, data: unknown) => {
          entry = data;
        },
        sendMessage: () => {},
      } as never,
      {
        cwd: "/r/x",
        repo: "o/r",
        branch: "feature/x",
        base: "main",
        head: "c".repeat(40),
        commits: 2,
        ready: false,
        title: "feat: x",
        body: "why",
      },
    );
    const plan = { id: "p2", title: "Build plan 1?" };
    session.asked = [
      plan,
      { id: draft.id, title: "Open the pull request for feature/x?" },
    ];
    session.said.push({
      type: "custom",
      id: "e-pr-1",
      parentId: session.said.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      customType: "github:notice",
      data: entry,
    });
    h.say(a, { type: "entry_appended" });
    h.ask(a);
    await vi.waitFor(() => expect(room().asking?.()).toBe(draft.id));
    expect(await to("open it")).toEqual([`steer with ${draft.id}: open it`]);
    // Dropped, it is no question any more, and hides none: the plan above it
    // is what the room asks again.
    session.said.push({
      type: "custom",
      id: "e-pr-2",
      parentId: "e-pr-1",
      timestamp: new Date().toISOString(),
      customType: "github:notice",
      data: { level: "quiet", text: "Dropped", settles: draft.id },
    });
    session.asked = [plan];
    h.say(a, { type: "entry_appended" });
    h.ask(a);
    await vi.waitFor(() => expect(room().asking?.()).toBe("p2"));
    expect(await to("go")).toEqual(["steer with p2: go"]);
    // Nothing waits: a message like any.
    h.session(a).asked = [];
    expect(await to("go")).toEqual(["steer: go"]);
  });

  it("asks here with the default of the record, and answers that request only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = start();
      await inside(h, a);
      h.ask(a, select("q1", "Which format?"), select("q2", "Which size?"));
      expect(asked()).toContain("Which format?");
      expect(asked()).toContain("at once");
      expect(asked()).toContain("→ Later");
      expect(screen()).toContain("! needs you");
      vi.setSystemTime(Date.now() + 1000);
      choose("\r");
      await settled();
      expect(h.session(a).calls).toEqual(["answer q1 Later"]);
      expect(asked()).toContain("Which size?");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves those of other sessions waiting, named in the footer, over going in and out", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    h.ask(a, select("q1", "Of a?"));
    expect(h.waiting()).toBe("! stream-export: Of a?");
    expect(asked()).not.toContain("Of a?");
    h.ask(b, select("q2", "Of b?"));
    expect(asked()).toContain("Of b?");
    mode.onEscape?.(modeContext);
    expect(currentRoom()).toBeUndefined();
    expect(asked()).not.toMatch(/Of [ab]/);
    expect(h.waiting()).toBe("! 2 · sort-list: Of b?");
    h.visits.enter(f.repo, a);
    expect(asked()).toContain("Of a?");
    expect(h.waiting()).toBe("! sort-list: Of b?");
    expect([h.session(a).calls, h.session(b).calls]).toEqual([[], []]);
  });

  it("closes one that is withdrawn, or whose session ends, without an answer", async () => {
    const h = start();
    await inside(h, a);
    h.ask(a, select("q1", "Which format?"));
    h.ask(a);
    expect(asked()).not.toContain("Which format?");
    h.ask(a, select("q2", "Which size?"));
    h.change(a, { name: "exited", reason: "Killed" });
    await settled();
    expect(asked()).not.toContain("Which size?");
    expect(h.session(a).calls).toEqual([]);
    expect(h.waiting()).toBeUndefined();
  });

  it("opens a line to type in only once asked for", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = start();
      await inside(h, a);
      h.ask(a, {
        request: "q1",
        method: "input",
        record: { type: "extension_ui_request", title: "Your name?" },
      });
      await settled();
      expect(asked()).toContain("Your name?");
      expect(h.input).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 1000);
      choose("\r");
      await settled();
      expect(h.session(a).calls).toEqual(["answer q1 typed"]);
      // One that follows an answer is what it led to, unless a key came since.
      const line = (request: string) => ({
        request,
        method: "input" as const,
        record: { type: "extension_ui_request", title: "Its name?" },
      });
      h.ask(a, line("q2"));
      await settled();
      expect(h.input).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 100);
      keyPressed();
      h.ask(a, line("q3"));
      await settled();
      expect(h.input).toHaveBeenCalledTimes(2);
      expect(asked()).toContain("Its name?");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a reply the user has not read", () => {
  let replies = 0;
  /** What a session that finished a turn has. */
  const replied = (says: string): { busy: boolean; reply: Reply } => ({
    busy: false,
    reply: { id: `r${++replies}`, says, read: false, at: Date.now() },
  });
  const reload = (h: ReturnType<typeof start>) => {
    // The one that is there now, which an earlier reload may have made.
    h.visits.close();
    visits = new Visits({
      ctx: h.ctx,
      repo: () => f.repo,
      host: h.host,
      obj: h.obj,
      archive: async () => true,
      orca: h.orca,
      health: h.health,
    });
    h.visits = visits;
    visits.resume();
    return visits;
  };
  const does = (h: ReturnType<typeof start>, key: string) =>
    standingText(
      objectiveStanding(
        f.repo,
        key,
        h.session(key) as unknown as ObjectiveSession,
      ),
    );
  it("needs them, as the footer says and no line in the chat, until they go in, and is their turn once they left", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    expect(does(h, a)).toBe("waits for a prompt");
    h.act(a, { busy: true });
    expect(h.waiting()).toBeUndefined();
    h.act(a, replied("Which format?"));
    h.act(a);
    expect(does(h, a)).toBe("needs you: Which format?");
    expect(h.waiting()).toBe("! stream-export: Which format?");
    reload(h);
    expect(h.waiting()).toBe("! stream-export: Which format?");
    h.visits.enter(f.repo, a);
    expect(h.waiting()).toBeUndefined();
    expect(screen()).toContain("· waits for a prompt");
    leaveRoom();
    expect(does(h, a)).toBe("your turn: Which format?");
    // Read, and not over: it waits on, and calls for nobody.
    expect(h.waiting()).toBe("stream-export: your turn: Which format?");
    expect(notifications()).toMatchObject([{ seen: true, urgency: "needs" }]);
    // Another one is another, and one without words needs them as well.
    h.act(a, replied(""));
    expect(h.waiting()).toBe("! stream-export: replied");
    expect(notifications()[0]?.seen).toBeUndefined();
    // What was read is read after a reload too, and still their turn.
    h.visits.enter(f.repo, a);
    leaveRoom();
    reload(h);
    expect([h.told, h.waiting()]).toEqual([[], "stream-export: your turn"]);
    // Its session works again, and no row says a reply.
    h.act(a, { busy: true });
    expect(h.waiting()).toBeUndefined();
    h.act(a, { busy: false });
    expect(h.waiting()).toBe("stream-export: your turn");
    // They wrote to it: its next turn began, which takes a read reply away.
    h.act(a, { busy: true, reply: undefined });
    h.act(a, { busy: false });
    expect(h.waiting()).toBeUndefined();
  });

  it("can be hidden, read or not, and stays hidden over a reload until another one comes", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    h.act(a, replied("Which format?"));
    const [unread] = notifications();
    expect([unread?.stays, typeof unread?.dismiss]).toEqual([
      undefined,
      "function",
    ]);
    unread?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
    // Whether it was read is as before, for whoever else goes by that.
    expect(does(h, a)).toBe("needs you: Which format?");
    reload(h);
    expect(h.waiting()).toBeUndefined();
    // Another reply is another thing to say.
    h.act(a, replied("And which size?"));
    expect(h.waiting()).toBe("! stream-export: And which size?");
    visits?.enter(f.repo, a);
    leaveRoom();
    const [read] = notifications();
    expect(read).toMatchObject({
      seen: true,
      reason: "your turn: And which size?",
    });
    expect(read?.revision).not.toBe(unread?.revision);
    read?.dismiss?.({} as ModeContext);
    expect(notifications()).toEqual([]);
    reload(h);
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
  });

  it("has been read when it came while they were there, over a reload too", async () => {
    const h = start();
    await inside(h, a);
    h.act(a, replied("Done"));
    expect(screen()).toContain("· waits for a prompt");
    leaveRoom();
    expect(does(h, a)).toBe("your turn: Done");
    h.visits.enter(f.repo, a);
    h.visits.close();
    // Nobody hears of it before the hub is back.
    Object.assign(h.session(a), replied("Done again"));
    reload(h);
    leaveRoom();
    expect(does(h, a)).toBe("your turn: Done again");
    expect([h.told, h.waiting()]).toEqual([
      [],
      "stream-export: your turn: Done again",
    ]);
  });

  it("has been read when they left between it and the end of its turn", async () => {
    const h = start();
    await inside(h, a);
    const { reply } = replied("Done");
    h.act(a, { busy: true, ending: reply });
    reply.read = false;
    h.say(a, { type: "message_end" });
    leaveRoom();
    h.act(a, { busy: false, ending: undefined, reply });
    expect(does(h, a)).toBe("your turn: Done");
    expect([h.told, h.waiting()]).toEqual([
      [],
      "stream-export: your turn: Done",
    ]);
  });

  it("waits until the worktree is set up", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    h.change(a, { name: "provisioning" });
    h.act(a, replied("Done"));
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
    h.change(a, { name: "ready" });
    expect(does(h, a)).toBe("needs you: Done");
    expect([h.told, h.waiting()]).toEqual([[], "! stream-export: Done"]);
  });

  it("waits for what else of the objective runs", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    const work = { id: "1", what: "an investigation" };
    h.act(a, { ...replied("I will report"), beside: [work] });
    expect(does(h, a)).toBe("waits for a prompt");
    // Then a message of the hub's has its turn first.
    h.act(a, { beside: [], queued: ["Hi"] });
    const planning = acquireOwnership(planningLock(f.repo, a));
    h.act(a, { queued: [] });
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
    planning.release();
    h.act(a);
    expect([h.told, h.waiting()]).toEqual([
      [],
      "! stream-export: I will report",
    ]);
  });

  it("goes with its session", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    h.act(a, replied("Which format?"));
    h.act(a, { stopped: true });
    h.change(a, { name: "exited", reason: "Stopped" });
    expect(does(h, a)).toBe("not running");
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
  });
});

describe("which objectives wait for the user, among the notifications", () => {
  /** A third objective. */
  let c: string;
  beforeAll(async () => {
    c = await f.objective("Roll the gear");
  });
  const reload = (h: ReturnType<typeof start>) => {
    // The one that is there now, which an earlier reload may have made.
    h.visits.close();
    visits = new Visits({
      ctx: h.ctx,
      repo: () => f.repo,
      host: h.host,
      obj: h.obj,
      archive: async () => true,
      orca: h.orca,
      health: h.health,
    });
    h.visits = visits;
    visits.resume();
    return visits;
  };
  let replies = 0;
  const replied = (says: string): { busy: boolean; reply: Reply } => ({
    busy: false,
    reply: { id: `w${++replies}`, says, read: false, at: Date.now() },
  });
  /** A build of objective `key` that its session ran ends. */
  const stopped = (
    h: ReturnType<typeof start>,
    key: string,
    cause: "completed" | "cancelled" | "failed",
    ended:
      | {
          says: string;
          level: "success" | "warning" | "error";
          decided?: string;
        }
      | undefined = cause === "failed"
      ? { says: "Stopped by an error", level: "error" }
      : undefined,
  ) => {
    h.session(key).notes.build = "";
    journal(f.repo, key, "executor-stopped", {
      executor: { kind: "loop" },
      reason: `Because ${cause}`,
      cause,
      ...(ended ? { ended } : {}),
    });
    h.act(key);
    h.act(key);
  };

  it("counts the objectives, names the one that waits since last, and falls back as they are answered or read", async () => {
    const h = start();
    for (const key of [a, b, c]) await inside(h, key);
    leaveRoom();
    expect(h.waiting()).toBeUndefined();
    // Two questions of one objective are one that waits, by its first.
    h.ask(a, select("q1", "Which\nformat?"));
    h.ask(a, select("q1", "Which\nformat?"), select("q2", "Which size?"));
    expect(h.waiting()).toBe("! stream-export: Which format?");
    h.act(b, replied("Shall I land it?"));
    expect(h.waiting()).toBe("! 2 · sort-list: Shall I land it?");
    h.ask(c, select("q3", "Roll it?"));
    expect(h.waiting()).toBe("! 3 · roll-gear: Roll it?");
    // Nothing of it is a line in the chat, and a reload says the same.
    reload(h);
    expect(h.told).toEqual([]);
    expect(h.waiting()).toBe("! 3 · roll-gear: Roll it?");
    // The newest is answered: the one before it is named.
    h.ask(c);
    expect(h.waiting()).toBe("! 2 · sort-list: Shall I land it?");
    // Inside one, the footer speaks of the others.
    visits?.enter(f.repo, b);
    expect(h.waiting()).toBe("! stream-export: Which format?");
    expect(room().statuses?.get("notifications")).toBe(
      "! stream-export: Which format?",
    );
    // Its reply is read by that, and stays so over a reload: it is counted
    // still, under what they have not seen.
    leaveRoom();
    expect(h.waiting()).toBe("! 2 · stream-export: Which format?");
    reload(h);
    expect(h.waiting()).toBe("! 2 · stream-export: Which format?");
    expect(notifications().map(({ name, seen }) => [name, seen])).toEqual([
      ["stream-export", undefined],
      ["sort-list", true],
    ]);
    // The first question is answered, and its second one still waits.
    h.ask(a, select("q2", "Which size?"));
    expect(h.waiting()).toBe("! 2 · stream-export: Which size?");
    // Only what they have seen is left: it calls for nobody.
    h.ask(a);
    expect([h.told, h.waiting()]).toEqual([
      [],
      "sort-list: your turn: Shall I land it?",
    ]);
  });

  it("says how a build ended and that a session did, seen once the user was in that objective, and there until it is over", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    leaveRoom();
    stopped(h, a, "completed", {
      says: "Finished, 1 check unverified",
      level: "warning",
      decided: "2",
    });
    // It neither needs them nor failed: said plainly, with no mark.
    const built =
      "its build ended · Finished, 1 check unverified · decided for you: 2";
    expect(h.waiting()).toBe(`stream-export: ${built}`);
    expect(notifications()[0]).toMatchObject({ urgency: "warning" });
    // The user stopped that one: nothing to tell.
    stopped(h, a, "cancelled");
    expect(h.waiting()).toBe(`stream-export: ${built}`);
    // Of one that has no such words, why it ended; it is one objective still.
    stopped(h, a, "failed");
    expect(h.waiting()).toBe(
      "! stream-export: its build ended · Stopped by an error · Because failed",
    );
    h.change(b, { name: "exited", reason: "The session\nwas killed" });
    h.act(b);
    expect(h.waiting()).toBe(
      "! 2 · sort-list: its session ended · The session was killed",
    );
    // What it asks comes before what ended there, and is the newer.
    h.ask(a, select("q1", "Go on?"));
    expect(h.waiting()).toBe("! 2 · stream-export: Go on?");
    expect(h.told).toEqual([]);
    // A reload brings back what is unread, in the same order.
    reload(h);
    expect(h.waiting()).toBe("! 2 · stream-export: Go on?");
    // In the room of the one, the other; and what ended here is seen.
    h.visits.enter(f.repo, a);
    expect(h.waiting()).toBe(
      "! sort-list: its session ended · The session was killed",
    );
    h.ask(a);
    leaveRoom();
    expect(h.waiting()).toBe(
      "! 2 · sort-list: its session ended · The session was killed",
    );
    expect(notifications().map(({ name, seen }) => [name, seen])).toEqual([
      ["sort-list", undefined],
      ["stream-export", true],
    ]);
    // Having its row on screen in the `o` view reads nothing: opening it does.
    const stop = followObjectives(
      () => {},
      () => ({ detail: b }),
    );
    h.act(b);
    stop();
    expect(h.waiting()).toBe(
      "! 2 · sort-list: its session ended · The session was killed",
    );
    // Going in starts it again, and that it ended is seen for as long as
    // the next one is not up.
    h.visits.enter(f.repo, b);
    leaveRoom();
    expect(h.waiting()).toBe(
      "2 · sort-list: its session ended · The session was killed",
    );
    reload(h);
    expect(h.waiting()).toBe(
      "2 · sort-list: its session ended · The session was killed",
    );
    expect(h.session(b).generation).toBe(2);
    h.change(b, { name: "ready" });
    // How the build ended is true until another one runs, or they hide it.
    const built2 =
      "stream-export: its build ended · Stopped by an error · Because failed";
    expect(h.waiting()).toBe(built2);
    // Inside, the list leaves it out; it is back when they leave.
    h.visits.enter(f.repo, a);
    expect(currentRoom()?.id).toBe(objectiveDir(f.repo, a));
    expect(notifications()).toEqual([]);
    leaveRoom();
    expect(h.waiting()).toBe(built2);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
    reload(h);
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
  });

  it("has seen what ended before the user's eyes, and keeps nothing of what they stopped or of a build another Pi ran", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    const failed =
      "sort-list: its build ended · Stopped by an error · Because failed";
    // In its room.
    stopped(h, b, "failed");
    leaveRoom();
    expect(h.waiting()).toBe(failed);
    expect(notifications()).toMatchObject([{ seen: true }]);
    // What they stopped themselves is no news, a build or a session.
    stopped(h, a, "cancelled");
    h.act(a, { stopped: true });
    h.change(a, { name: "exited", reason: "Stopped" });
    stopped(h, b, "failed");
    // Another end of the same is the one that is said, and unseen.
    expect(h.waiting()).toBe(`! ${failed}`);
    expect(h.session(b).notes.unread).toHaveLength(1);
    visits?.enter(f.repo, b);
    leaveRoom();
    // Before its session took the objective, and after it was gone.
    const session = h.session(b);
    const build = () =>
      journal(f.repo, b, "executor-stopped", {
        executor: { kind: "loop" },
        reason: "In another Pi",
        cause: "completed",
      });
    session.notes.build = "";
    build();
    session.owned = {};
    h.act(b);
    await settled();
    session.owned = { from: new Date().toISOString() };
    h.act(b);
    session.owned.to = new Date().toISOString();
    await settled();
    build();
    h.act(b, { stopped: true });
    reload(h);
    expect([h.told, h.waiting()]).toEqual([[], failed]);
  });

  it("says the plan that waits, and neither beside it nor in its place a reply that was held back while it was made", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    leaveRoom();
    // The turn that began the planning ended with a word about it, which the
    // user has not read; while the planning runs it does not need them.
    const planning = { id: "1", what: "its planning" };
    h.act(a, { ...replied("It's planning now…"), beside: [planning] });
    expect(h.waiting()).toBeUndefined();
    h.ask(b, select("q1", "Of b?"));
    // The planning ends and its plan waits: the reply is free by the same.
    h.act(a, { beside: [], asked: [{ id: "p1", title: "Build plan 1?" }] });
    h.act(a);
    expect(h.waiting()).toBe("! 2 · stream-export: Build plan 1?");
    h.ask(b);
    expect(h.waiting()).toBe("! stream-export: Build plan 1?");
    expect(h.told).toEqual([]);
    // Both are needs of its session, which the hub's model hears of.
    expect(h.session(a).notes.news.map(({ says }) => says)).toEqual([
      "Build plan 1?",
      "It's planning now…",
    ]);
    // The plan is answered in the room, where the reply is read too.
    visits?.enter(f.repo, a);
    h.act(a, { asked: [] });
    leaveRoom();
    expect([h.told, h.waiting()]).toEqual([
      [],
      "stream-export: your turn: It's planning now…",
    ]);
  });

  it("is one row an objective, with its slug, when it began to wait and what opens it, and only a question cannot be dismissed", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    await inside(h, c);
    leaveRoom();
    const before = Date.now();
    h.ask(a, select("q1", "Which format?"));
    h.act(b, replied("Shall I land it?"));
    h.change(c, { name: "exited", reason: "Killed" });
    const rows = () =>
      notifications().map(
        ({ source, title, name, urgency, reason }) =>
          `${source} ${urgency} ${title} (${name}): ${reason}`,
      );
    expect(rows()).toEqual([
      "objective failed Roll the gear (roll-gear): its session ended · Killed",
      "objective needs Sort the list (sort-list): Shall I land it?",
      "objective needs Stream the export (stream-export): Which format?",
    ]);
    const [ended, reply, question] = notifications();
    for (const one of [ended, reply, question])
      expect(one?.since).toBeGreaterThanOrEqual(before);
    // The footer names the newest of what needs them, before what failed.
    expect(h.waiting()).toBe("! 3 · sort-list: Shall I land it?");
    // A question stays until it is answered; a reply may be hidden.
    expect([question?.dismiss, typeof reply?.dismiss]).toEqual([
      undefined,
      "function",
    ]);
    expect(question?.stays).toMatch(/waits for your answer/);
    expect([reply?.stays, ended?.stays]).toEqual([undefined, undefined]);
    // Opening one is the `/obj open` line of its key, to where the key was pressed.
    const sent = vi.fn();
    const mode = {
      switchTo: vi.fn(),
      target: { deliver: sent },
    } as unknown as ModeContext;
    registerSlashAlias({} as never, { name: "obj", description: "" });
    expect(question?.open(mode)).toBeUndefined();
    expect(mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
    expect(sent).toHaveBeenCalledExactlyOnceWith(
      `/obj open ${a}`,
      "prompt",
      expect.any(Function),
    );
    // An end is dismissed, and stays so over a reload; the hub's model heard it.
    ended?.dismiss?.(mode);
    expect(rows()).toHaveLength(2);
    reload(h);
    expect(rows()).toHaveLength(2);
    expect(h.session(c).notes.news).toHaveLength(1);
    // In a room, neither the list nor its footer has the room's objective.
    visits?.enter(f.repo, b);
    expect(rows()).toEqual([
      "objective needs Stream the export (stream-export): Which format?",
    ]);
    expect(room().statuses?.get("notifications")).toBe(
      "! stream-export: Which format?",
    );
  });

  it("goes by when each thing happened for what it missed over a reload, not by the order it finds them in", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    leaveRoom();
    h.visits.close();
    // While nobody listens, the second one ends first and the first one last.
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    h.session(b).state = { name: "exited", reason: "Killed first" };
    h.session(b).owned.to = ago(9000);
    Object.assign(h.session(a), replied("Shall I?"), {
      reply: {
        id: "late",
        says: "Shall I?",
        read: false,
        at: Date.now() - 4000,
      },
    });
    reload(h);
    expect(h.waiting()).toBe("! 2 · stream-export: Shall I?");
    // What is noted as it happens is the newer, whatever it says of when.
    h.session(a).reply = undefined;
    h.act(a);
    stopped(h, a, "failed");
    expect(h.waiting()).toBe(
      "! 2 · stream-export: its build ended · Stopped by an error · Because failed",
    );
  });

  it("drops what ended once the same began again: a build that runs, a session that is up", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    leaveRoom();
    stopped(h, a, "failed");
    h.change(a, { name: "exited", reason: "Killed" });
    expect(h.waiting()).toBe("! stream-export: its session ended · Killed");
    // The hub opens it again, and nobody goes in: it is up, so that it ended
    // is true no more, and what its build came to still is.
    const next = h.host.open({ repo: f.repo, key: a } as never);
    expect(next.generation).toBe(2);
    h.change(a, { name: "launching" });
    expect(h.waiting()).toBe("! stream-export: its session ended · Killed");
    h.change(a, { name: "ready" });
    expect(h.waiting()).toBe(
      "! stream-export: its build ended · Stopped by an error · Because failed",
    );
    // A build of it runs again: the one before is no news.
    const build = acquireOwnership(executorLock(f.repo, a));
    try {
      // The lock alone says nothing of that: the build that ended holds its
      // own for a moment longer.
      h.act(a);
      expect(h.waiting()).toBe(
        "! stream-export: its build ended · Stopped by an error · Because failed",
      );
      await settled();
      journal(f.repo, a, "executor-started", {
        executor: { kind: "loop" },
        phases: [],
      });
      h.act(a);
      expect(h.waiting()).toBeUndefined();
    } finally {
      build.release();
    }
    h.act(a);
    expect(h.waiting()).toBeUndefined();
    // Of two ends of a kind the later one is what there is to say.
    stopped(h, b, "failed");
    stopped(h, b, "completed", { says: "Finished", level: "success" });
    expect(h.session(b).notes.unread).toHaveLength(1);
    expect(h.waiting()).toBe("sort-list: its build ended · Finished");
    expect(notifications()[0]).toMatchObject({ urgency: "finished" });
    // The hub's model still hears of each.
    expect(h.session(b).notes.news).toHaveLength(2);
    expect(h.told).toEqual([]);
  });

  it("takes what a host from before an update noted as it is: nothing unread, and its news the oldest", async () => {
    const h = start();
    await inside(h, a);
    await inside(h, b);
    leaveRoom();
    // Such a host is not replaced by a reload, and its notes know neither.
    const notes = h.session(a).notes as unknown as Record<string, unknown>;
    delete notes.unread;
    h.session(a).notes.news.push({
      what: "needs you",
      says: "From before?",
      level: "warning",
      request: "q0",
    } as never);
    h.session(a).notes.questions.add("q0");
    h.session(a).notes.told = 1;
    h.session(a).questions = [select("q0", "From before?")];
    reload(h);
    expect(h.waiting()).toBe("! stream-export: From before?");
    h.ask(b, select("q1", "Of b?"));
    h.ask(a, select("q0", "From before?"));
    expect(h.waiting()).toBe("! 2 · sort-list: Of b?");
    h.ask(a);
    stopped(h, a, "failed");
    // The newest is first in the list, and the footer names what needs them.
    expect(notifications().map(({ name }) => name)).toEqual([
      "stream-export",
      "sort-list",
    ]);
    expect(h.waiting()).toBe("! 2 · sort-list: Of b?");
    expect(h.told).toEqual([]);
  });

  it("has what a tool of the hub asked in vain until it is opened or dismissed, and says it whole in its room, once", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    const lose = () => {
      h.session(a).notes.news.push({
        what: "it was not started",
        says: "No plan\nyet",
        level: "error",
        unseen: true,
        at: Date.now(),
      });
      h.act(a);
      h.act(a);
    };
    lose();
    expect(h.waiting()).toBe(
      "! stream-export: it was not started · No plan yet",
    );
    // A build that begins does not make it untrue: nobody read it.
    const build = acquireOwnership(executorLock(f.repo, a));
    try {
      h.act(a);
      expect(h.waiting()).toBe(
        "! stream-export: it was not started · No plan yet",
      );
    } finally {
      build.release();
    }
    reload(h);
    expect(h.told).toEqual([]);
    expect(notifications()).toMatchObject([
      { source: "objective", urgency: "failed", title: "Stream the export" },
    ]);
    // Opened, it is said in the room, where nothing else shows it.
    visits?.enter(f.repo, a);
    expect(h.waiting()).toBeUndefined();
    const said = () => screen().split("it was not started: No plan").length;
    expect(said()).toBe(2);
    leaveRoom();
    visits?.enter(f.repo, a);
    expect(said()).toBe(2);
    leaveRoom();
    expect(h.waiting()).toBeUndefined();
    // Dismissed instead, it is said nowhere.
    lose();
    const [again] = notifications();
    again?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
    visits?.enter(f.repo, a);
    expect(said()).toBe(2);
    expect(h.told).toEqual([]);
  });

  it("has a problem that a session tells of while nobody is in it, and no line in the hub's chat", async () => {
    const h = start();
    await inside(h, a);
    // In its room it is said there, and waits nowhere.
    h.tell(h.session(a), { type: "problem", message: "No lock to release" });
    expect(screen()).toContain("No lock to release");
    leaveRoom();
    expect(h.waiting()).toBeUndefined();
    h.tell(h.session(a), { type: "problem", message: "Its lock\nis held" });
    expect(h.told).toEqual([]);
    expect(h.waiting()).toBe(
      "stream-export: its session has a problem · Its lock is held",
    );
    expect(notifications()[0]).toMatchObject({ urgency: "warning" });
    expect(h.session(a).notes.news).toEqual([]);
    reload(h);
    expect(h.waiting()).toBe(
      "stream-export: its session has a problem · Its lock is held",
    );
    visits?.enter(f.repo, a);
    expect(screen()).toContain("its session has a problem: Its lock");
    expect(h.waiting()).toBeUndefined();
  });

  it("keeps how a build ended that a hub reads while that build still holds its lock", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    h.visits.close();
    // The build wrote its end and has not let go yet; the hub reloads.
    journal(f.repo, a, "executor-started", {
      executor: { kind: "loop" },
      phases: [],
    });
    const build = acquireOwnership(executorLock(f.repo, a));
    h.session(a).notes.build = "";
    await settled();
    journal(f.repo, a, "executor-stopped", {
      executor: { kind: "loop" },
      reason: "Because failed",
      cause: "failed",
      ended: { says: "Stopped by an error", level: "error" },
    });
    const said =
      "! stream-export: its build ended · Stopped by an error · Because failed";
    try {
      reload(h);
      expect(h.waiting()).toBe(said);
    } finally {
      build.release();
    }
    h.act(a);
    expect(h.waiting()).toBe(said);
  });

  it("has only the objectives of the repository the hub is in, and keeps the others' for when it is back", async () => {
    let repo: typeof f.repo | undefined;
    const h = start({ repo: () => repo });
    await inside(h, a);
    leaveRoom();
    stopped(h, a, "failed");
    // Where the hub is, is not known yet.
    expect(notifications()).toEqual([]);
    // Another repository: nothing of this one waits there, or is dismissed.
    repo = { ...f.repo, storage: `${f.repo.storage}-other` };
    h.visits.changed();
    expect(notifications()).toEqual([]);
    expect(h.session(a).notes.unread).toHaveLength(1);
    repo = f.repo;
    h.visits.changed();
    expect(h.waiting()).toBe(
      "! stream-export: its build ended · Stopped by an error · Because failed",
    );
  });

  it("dismisses of an objective what its row said, and nothing that came since", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    const lose = (says: string) => {
      h.session(a).notes.news.push({
        what: "it was not started",
        says,
        level: "error",
        unseen: true,
        at: Date.now(),
      });
      h.act(a);
    };
    lose("No plan yet");
    const [first] = notifications();
    lose("No outcome yet");
    const [second] = notifications();
    // The same objective, and another thing to say.
    expect(second?.key).toBe(first?.key);
    expect(second?.revision).not.toBe(first?.revision);
    expect(second?.reason).toBe("it was not started · No outcome yet");
    first?.dismiss?.({} as ModeContext);
    expect(notifications()).toMatchObject([
      { reason: "it was not started · No outcome yet" },
    ]);
    expect(h.session(a).notes.unread).toHaveLength(1);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(notifications()).toEqual([]);
    // What it asks is another thing again, by the question.
    h.ask(a, select("q1", "Go on?"));
    const asks = notifications()[0]?.revision;
    h.ask(a, select("q2", "Really?"));
    expect(notifications()[0]?.revision).not.toBe(asks);
  });

  it("says what the user has seen only under what they have not, the reply before the end, and hides all of it at once", async () => {
    const h = start();
    await inside(h, a);
    // Before their eyes: its build ended, and it replied.
    stopped(h, a, "failed");
    h.act(a, replied("Shall I?"));
    leaveRoom();
    expect(notifications()).toMatchObject([
      { seen: true, urgency: "needs", reason: "your turn: Shall I?" },
    ]);
    expect(h.session(a).notes.unread).toMatchObject([
      { what: "its build ended", seen: true },
    ]);
    // Over a reload it is the same, and nothing is said of it.
    reload(h);
    expect([h.told, h.waiting()]).toEqual([
      [],
      "stream-export: your turn: Shall I?",
    ]);
    // One key takes all that was seen: nobody presses twice for old things.
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(notifications()).toEqual([]);
    expect(h.session(a).notes.unread).toEqual([]);
    expect(h.session(a).reply).toMatchObject({ read: true, hidden: true });
    reload(h);
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
  });

  it("hides with a row what it said and what was seen, and shows what is unseen under it", async () => {
    const h = start();
    await inside(h, a);
    stopped(h, a, "failed");
    h.act(a, replied("Shall I?"));
    leaveRoom();
    const lose = (says: string) => {
      h.session(a).notes.news.push({
        what: "it was not started",
        says,
        level: "error",
        unseen: true,
        at: Date.now(),
      });
      h.act(a);
    };
    lose("No plan yet");
    lose("No outcome yet");
    // What they have not seen comes before the reply they read.
    expect(notifications()).toMatchObject([
      { reason: "it was not started · No outcome yet", urgency: "failed" },
    ]);
    expect(notifications()[0]?.seen).toBeUndefined();
    notifications()[0]?.dismiss?.({} as ModeContext);
    // The older one was under it, unseen: it shows, and all that was seen is gone.
    expect(notifications()).toMatchObject([
      { reason: "it was not started · No plan yet" },
    ]);
    expect(h.session(a).notes.unread).toHaveLength(1);
    expect(h.session(a).reply?.hidden).toBe(true);
    // A reply they have not read comes before it, and is hidden alone.
    h.act(a, replied("And now?"));
    expect(h.waiting()).toBe("! stream-export: And now?");
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBe(
      "! stream-export: it was not started · No plan yet",
    );
    // A question is over everything, and takes no dismissal.
    h.ask(a, select("q1", "Go on?"));
    expect(notifications()).toMatchObject([
      {
        reason: "Go on?",
        stays: expect.stringMatching(/waits for your answer/),
      },
    ]);
    expect(notifications()[0]?.dismiss).toBeUndefined();
  });

  it("reads what a host from before an update keeps, which says of nothing that it was seen or hidden", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    // Such a host is not replaced by a reload: its reply has no time, and
    // its notes neither the list nor a word of what was seen.
    h.act(a, {
      busy: false,
      reply: { id: "old", says: "Done", read: true } as never,
    });
    expect(h.waiting()).toBe("stream-export: your turn: Done");
    expect(notifications()[0]?.since).toBeUndefined();
    const notes = h.session(a).notes as unknown as Record<string, unknown>;
    delete notes.unread;
    unreadOf(h.session(a).notes).push({
      what: "its build ended",
      level: "warning",
    } as never);
    h.visits.changed();
    // Not seen, as far as anybody knows.
    expect(h.waiting()).toBe("stream-export: its build ended");
    expect(notifications()[0]?.seen).toBeUndefined();
    visits?.enter(f.repo, a);
    leaveRoom();
    expect(notifications()).toMatchObject([
      { seen: true, reason: "your turn: Done" },
    ]);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(notifications()).toEqual([]);
  });

  it("hides a reply the user read with what else was seen, also while something runs and no row says it", async () => {
    const h = start();
    await inside(h, a);
    stopped(h, a, "failed");
    h.act(a, replied("Shall I?"));
    // A command of theirs runs on: the reply is kept, and is nobody's turn.
    h.act(a, { busy: true });
    leaveRoom();
    const built =
      "stream-export: its build ended · Stopped by an error · Because failed";
    expect(h.waiting()).toBe(built);
    const [row] = notifications();
    h.act(a, { busy: false });
    // The same things, and another row: it says their turn now.
    expect(h.waiting()).toBe("stream-export: your turn: Shall I?");
    expect(notifications()[0]?.revision).not.toBe(row?.revision);
    h.act(a, { busy: true });
    expect(notifications()[0]?.revision).toBe(row?.revision);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
    // The command is over: nothing of what was hidden comes back.
    h.act(a, { busy: false });
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
    // A reply they have not read is not taken along with another row.
    stopped(h, a, "failed");
    h.act(a, { ...replied("And now?"), busy: true });
    expect(h.waiting()).toBe(`! ${built}`);
    notifications()[0]?.dismiss?.({} as ModeContext);
    h.act(a, { busy: false });
    expect(h.waiting()).toBe("! stream-export: And now?");
  });

  it("tells two problems of one moment that say the same apart, so that hiding one hides one", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    const at = Date.now();
    // As a host from before an update notes them too, which says no time.
    for (const time of [at, at, undefined])
      unreadOf(h.session(a).notes).push({
        what: PROBLEM,
        says: "Commands it started may still be running",
        level: "warning",
        unseen: true,
        ...(time === undefined ? {} : { at: time }),
      } as never);
    h.visits.changed();
    const revisions = new Set<string | undefined>();
    for (const left of [2, 1, 0]) {
      const [row] = notifications();
      revisions.add(row?.revision);
      // Asked again, it is the same one.
      expect(notifications()[0]?.revision).toBe(row?.revision);
      row?.dismiss?.({} as ModeContext);
      expect(h.session(a).notes.unread).toHaveLength(left);
    }
    expect(revisions.size).toBe(3);
    // One that its session tells of is never noted at the time of another.
    h.tell(h.session(a), { type: "problem", message: "One" });
    h.tell(h.session(a), { type: "problem", message: "Two" });
    const [one, two] = h.session(a).notes.unread;
    expect(two?.at).toBeGreaterThan(one?.at ?? 0);
    expect(notifications()).toMatchObject([
      { reason: "its session has a problem · Two" },
    ]);
  });

  /** What the rows say. */
  const reasons = () => notifications().map(({ reason }) => reason);
  const failed = "its build ended · Stopped by an error · Because failed";

  it("drops how a build ended for one that began and ended since while no hub listened", async () => {
    // Its journal's times tell its builds apart: an objective of its own,
    // and the clock is the test's.
    const d = await f.objective("Time the builds");
    const h = start();
    await inside(h, d);
    leaveRoom();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      stopped(h, d, "failed");
      expect(reasons()).toEqual([failed]);
      // The start of the very build that ended is no later one.
      reload(h);
      expect(reasons()).toEqual([failed]);
      h.visits.close();
      vi.setSystemTime(Date.now() + 10);
      // Another build of it runs and is stopped by the user, unheard.
      journal(f.repo, d, "executor-started", {
        executor: { kind: "loop" },
        phases: [],
      });
      journal(f.repo, d, "executor-stopped", {
        executor: { kind: "loop" },
        reason: "Because cancelled",
        cause: "cancelled",
      });
      reload(h);
      expect([h.told, reasons()]).toEqual([[], []]);
      expect(h.session(d).notes.unread).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops how a build ended for one that another Pi began, heard of from nobody, as the list is asked for", async () => {
    const d = await f.objective("Time the other builds");
    const h = start();
    await inside(h, d);
    leaveRoom();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Its build failed, and then its session died: that says no more.
      stopped(h, d, "failed");
      h.change(d, { name: "exited", reason: "Killed" });
      expect(reasons()).toEqual(["its session ended · Killed"]);
      expect(h.session(d).notes.unread).toHaveLength(2);
      vi.setSystemTime(Date.now() + 10);
      journal(f.repo, d, "executor-started", {
        executor: { kind: "loop" },
        phases: [],
      });
      // No event and no reload: asking the list again, as r does, reads it.
      refreshNotifications();
      expect(reasons()).toEqual(["its session ended · Killed"]);
      expect(h.session(d).notes.unread).toMatchObject([
        { what: "its session ended" },
      ]);
      notifications()[0]?.dismiss?.({} as ModeContext);
      expect([h.told, reasons()]).toEqual([[], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes by where a build's start and its end are in the journal, not by a clock that was set back", async () => {
    const d = await f.objective("Set the clock back");
    const h = start();
    await inside(h, d);
    leaveRoom();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const began = Date.now();
      // Its session has the objective since before either time.
      h.session(d).owned = { from: new Date(began - 600_000).toISOString() };
      const start = () =>
        journal(f.repo, d, "executor-started", {
          executor: { kind: "loop" },
          phases: [],
        });
      // It begins, the clock is corrected, and it fails before it began.
      start();
      vi.setSystemTime(began - 60_000);
      stopped(h, d, "failed");
      refreshNotifications();
      expect(reasons()).toEqual([failed]);
      // An end that the journal has not is kept, whatever began.
      const [end] = h.session(d).notes.unread;
      const at = end?.build;
      Object.assign(end as object, { build: "2000-01-01T00:00:00.000Z" });
      refreshNotifications();
      expect(reasons()).toEqual([failed]);
      Object.assign(end as object, { build: at });
      // The next build is one, although its start is the earliest of all.
      vi.setSystemTime(began - 120_000);
      start();
      refreshNotifications();
      expect([h.told, reasons()]).toEqual([[], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has no row of a read reply whose lock cannot be looked at, and every other row, also as the hub starts", async () => {
    const d = await f.objective("Lock the vault");
    const h = start();
    await inside(h, b);
    await inside(h, d);
    h.act(d, replied("Done"));
    leaveRoom();
    h.ask(b, select("q1", "Of b?"));
    expect(reasons()).toEqual(["Of b?", "your turn: Done"]);
    // Nobody may look into the lock of its build.
    const lock = executorLock(f.repo, d);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner.json"), "{}");
    fs.chmodSync(lock, 0);
    try {
      expect(() =>
        standingReply(h.session(d) as unknown as ObjectiveSession),
      ).toThrow();
      // A reply that was read needs nobody: nothing is looked up for that.
      expect(needsOf(h.session(d) as unknown as ObjectiveSession)).toEqual([]);
      refreshNotifications();
      expect(reasons()).toEqual(["Of b?"]);
      expect(() => reload(h)).not.toThrow();
      expect([h.told, reasons()]).toEqual([[], ["Of b?"]]);
    } finally {
      fs.chmodSync(lock, 0o700);
      fs.rmSync(lock, { recursive: true });
    }
    refreshNotifications();
    expect(reasons()).toEqual(["Of b?", "your turn: Done"]);
  });

  it("hides with a row a reply the user read whose turn is not over yet", async () => {
    const h = start();
    await inside(h, a);
    stopped(h, a, "failed");
    // Its last message is before them, and the turn goes on, as it compacts.
    const { reply } = replied("Shall I?");
    h.act(a, { busy: true, ending: reply });
    h.say(a, { type: "message_end" });
    expect(reply.read).toBe(true);
    leaveRoom();
    const built =
      "stream-export: its build ended · Stopped by an error · Because failed";
    expect(h.waiting()).toBe(built);
    const before = notifications()[0]?.revision;
    // Without it the row is of less, and so another.
    h.act(a, { ending: undefined });
    expect(notifications()[0]?.revision).not.toBe(before);
    h.act(a, { ending: reply });
    expect(notifications()[0]?.revision).toBe(before);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
    // The turn is over: what was hidden is no turn of theirs.
    h.act(a, { busy: false, ending: undefined, reply });
    expect([h.told, h.waiting()]).toEqual([[], undefined]);
  });

  it("keeps how a build ended over a new conversation of the objective: /new is no other build", async () => {
    const h = start();
    await inside(h, a);
    stopped(h, a, "failed");
    expect(await room().send("/new", "prompt")).toBeUndefined();
    expect(h.session(a).generation).toBe(2);
    h.change(a, { name: "ready" });
    leaveRoom();
    expect(notifications()).toMatchObject([
      {
        seen: true,
        reason: "its build ended · Stopped by an error · Because failed",
      },
    ]);
    notifications()[0]?.dismiss?.({} as ModeContext);
    expect(h.waiting()).toBeUndefined();
  });

  it("says that the list may be another for what the other objectives do, not for a turn in the one the user is in", async () => {
    const h = start();
    await inside(h, b);
    await inside(h, a);
    h.ask(b, select("q1", "Of b?"));
    const heard = vi.fn();
    const stop = followNotifications(heard);
    try {
      h.act(a, { busy: true });
      h.act(a, replied("Done"));
      h.ask(a, select("q2", "Of a?"));
      expect(heard).not.toHaveBeenCalled();
      expect(h.waiting()).toBe("! sort-list: Of b?");
      h.ask(b);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("settles with a close what was asked in vain while no hub listened, and hands back a problem the stop ran into", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    stopped(h, a, "failed");
    // The user closes it: what ended there is read.
    expect(retire(h.host, f.repo, a)).toEqual([]);
    // The hub reloads while its session stops, and a message is lost with it.
    h.visits.close();
    h.session(a).notes.news.push({
      what: "the hub's message was not delivered",
      says: "Too late",
      level: "error",
      unseen: true,
      at: Date.now(),
    });
    // The stop itself could not clean up, which no close settles.
    unreadOf(h.session(a).notes).push({
      what: PROBLEM,
      says: "Commands it started may still be running",
      level: "warning",
      unseen: true,
      at: Date.now(),
    });
    const heard = h.session(a).notes.heard;
    expect(retire(h.host, f.repo, a)).toEqual([
      "Commands it started may still be running",
    ]);
    // Until somebody said it, it waits: for the hub that comes.
    reload(h);
    expect(h.waiting()).toBe(
      "stream-export: its session has a problem · Commands it started may still be running",
    );
    saidProblems(h.host, f.repo, a);
    visits?.changed();
    expect(h.waiting()).toBeUndefined();
    expect(h.session(a).notes.unread).toEqual([]);
    // The hub's model still hears of the message.
    expect(h.session(a).notes.heard).toBe(heard);
    expect(h.session(a).notes.news.at(-1)?.says).toBe("Too late");
  });

  it("has nothing of an objective that was closed or archived from outside it", async () => {
    const h = start();
    await inside(h, a);
    leaveRoom();
    stopped(h, a, "failed");
    expect(h.waiting()).toBe(
      "! stream-export: its build ended · Stopped by an error · Because failed",
    );
    h.visits.retire(f.repo, a);
    expect(h.waiting()).toBeUndefined();
    reload(h);
    expect(h.waiting()).toBeUndefined();
  });
});

it("says in the first row that a build runs, not that prompts are taken, and that a question needs the user", async () => {
  const c = await f.objective("Two files", true);
  const h = start();
  await inside(h, c);
  expect(screen()).toContain("Two files · waits for a prompt");
  h.act(c, { busy: true });
  expect(screen()).toContain("Two files · working");
  const build = acquireOwnership(executorLock(f.repo, c));
  try {
    updatePhase(f.repo, c, "P1", {
      state: "active",
      executor: { kind: "loop" },
    });
    h.act(c, { busy: false });
    expect(screen()).toContain("Two files · building P1 of 2");
    h.ask(c, select("q1", "Waive it?"));
    expect(screen()).toContain("Two files · ! needs you");
  } finally {
    build.release();
  }
});

it("opens no line to type in once the user is out, and closes one they left open", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const h = start();
    await inside(h, a);
    h.ask(a, {
      request: "q1",
      method: "input",
      record: { type: "extension_ui_request", title: "Your name?" },
    });
    vi.setSystemTime(Date.now() + 1000);
    // Both keys in one read of the terminal.
    choose("\r");
    leaveRoom();
    await settled();
    expect(h.input).not.toHaveBeenCalled();
    expect(h.waiting()).toBe("! stream-export: Your name?");
    h.visits.enter(f.repo, a);
    await settled();
    expect(asked()).toContain("Your name?");
    let signal: AbortSignal | undefined;
    h.input.mockImplementationOnce((...args: unknown[]) => {
      ({ signal } = args[2] as { signal: AbortSignal });
      return new Promise((resolve) =>
        signal?.addEventListener("abort", () => resolve(undefined)),
      );
    });
    choose("\r");
    await settled();
    expect(signal?.aborted).toBe(false);
    leaveRoom();
    await settled();
    expect(signal?.aborted).toBe(true);
    h.visits.enter(f.repo, a);
    await settled();
    expect(asked()).toContain("Your name?");
    expect(h.session(a).calls).toEqual([]);
    choose("\r");
    await settled();
    expect(h.session(a).calls).toEqual(["answer q1 typed"]);
  } finally {
    vi.useRealTimers();
  }
});

it("comes back to the same objective after a reload, its session, draft and questions with it", async () => {
  const h = start();
  await inside(h, a);
  room().input.draft = "half a line";
  h.ask(a, select("q1", "Which format?"));
  h.visits.close();
  expect(currentRoom()).toBeUndefined();
  detachPickHost(picks, true);
  await settled();
  expect(h.session(a).calls).toEqual([]);

  const t = terminal();
  // The editor comes after it.
  detachPickHost(picks);
  const dialog = vi.fn();
  Object.assign(t.ctx.ui, { select: dialog });
  visits = new Visits({
    ctx: t.ctx,
    repo: () => f.repo,
    host: h.host,
    obj: h.obj,
    archive: async () => true,
    orca: () => {},
    health: () => {},
  });
  visits.resume();
  await settled();
  expect(dialog).not.toHaveBeenCalled();
  attachPickHost(picks);
  expect(visits.current).toBe(a);
  expect(room().input.draft).toBe("half a line");
  expect(asked()).toContain("Which format?");
  leaveRoom();
  visits.close();
  // Out of it, a reload stays in the hub.
  visits = new Visits({
    ctx: t.ctx,
    repo: () => f.repo,
    host: h.host,
    obj: h.obj,
    archive: async () => true,
    orca: () => {},
    health: () => {},
  });
  visits.resume();
  expect(currentRoom()).toBeUndefined();
});

it("talks to a real session, which starts a new objective by itself, outlives going out and says how it was killed", async () => {
  const t = terminal();
  const { host } = f.hub();
  const launch = { entry: ENTRY, pi: "/nowhere/pi" };
  visits = new Visits({
    ctx: t.ctx,
    repo: () => f.repo,
    host,
    launch,
    obj: async () => {},
    archive: async () => true,
    orca: () => {},
    health: () => {},
  });
  host.created(f.repo, a);
  visits.enter(f.repo, a);
  const own = room();
  await vi.waitFor(() => expect(screen()).toContain("did not start"));
  // A launch that failed does not lose it.
  launch.pi = PI;
  visits.enter(f.repo, a);
  await vi.waitFor(
    () => expect(screen()).toMatch(/Created · from the hub[\s\S]*ok/),
    { interval: 50 },
  );
  await own.send(
    JSON.stringify([
      [
        "question",
        {
          objective: a,
          question: "Which format?",
          options: [
            { label: "CSV", description: "plain" },
            { label: "Parquet", description: "typed" },
          ],
        },
      ],
    ]),
    "prompt",
  );
  await vi.waitFor(() => expect(asked()).toContain("Which format?"));
  leaveRoom();
  expect(t.waiting()).toBe("! stream-export: Which format?");
  enterRoom(own);
  expect(asked()).toContain("Which format?");
  process.kill(f.pid(a), "SIGKILL");
  await vi.waitFor(() => expect(screen()).toContain("The session ended: "));
  expect(asked()).not.toContain("Which format?");
  // The conversation stays.
  expect(screen()).toContain("question");
  expect(screen()).toMatch(/being\s+recovered: try again in about/);
  f.expire(sessionLock(f.repo, a));
});

describe("/obj in a hub", () => {
  const hub = (entry: string) =>
    startPi({
      cwd: f.bare.main,
      mode: "tui",
      wire: (api) => wireOrca(api, { sessions: { entry, pi: PI } }),
    });

  it("creates an objective and goes into its session, and no word of it enters the hub", async () => {
    const pi = await hub(ENTRY);
    try {
      await pi.say("/obj new Cache the answers");
      const { id } = room();
      const key = path.basename(id);
      const { idea, slug } = loadObjective(f.repo, key);
      expect(idea).toBe("Cache the answers");
      // Nothing of its start is the hub's to lose.
      await pi.runtime.session.reload();
      expect(room().id).toBe(id);
      await vi.waitFor(
        () => expect(screen()).toMatch(/Created · from the hub[\s\S]*ok/),
        { interval: 50 },
      );
      expect(pi.requests).toEqual([]);
      expect(JSON.stringify(pi.session.messages)).not.toContain("Cache");
      expect(loadedObjective(f.repo)).toBeUndefined();
      // Out, and in again by its name: the same session.
      const pid = f.pid(key);
      leaveRoom();
      await pi.say(`/obj open ${slug}`);
      expect(room().id).toBe(id);
      expect(f.pid(key)).toBe(pid);
      // A build is not stopped by an archive, however slow it is.
      const build = acquireOwnership(executorLock(f.repo, key));
      f.expire(executorLock(f.repo, key));
      expect(room().send("/obj archive", "prompt")).toBeUndefined();
      await vi.waitFor(() =>
        expect(pi.said().at(-1)).toContain("A build of Cache the answers runs"),
      );
      expect([room().id, alive(pid)]).toEqual([id, true]);
      expect(loadObjective(f.repo, key).archive).toBeUndefined();
      build.release();
      // Archiving ends the session, which owns it, and leaves the room.
      await pi.say(`/obj archive ${slug}`);
      expect(pi.ui.confirm).not.toHaveBeenCalled();
      expect(currentRoom()).toBeUndefined();
      expect(loadObjective(f.repo, key).archive).toBeDefined();
      expect(alive(pid)).toBe(false);
      expect(pi.errors).toEqual([]);
    } finally {
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("starts a new session of the objective the user is in with /new, who stays there", async () => {
    const key = await f.objective("Fresh start");
    const pi = await hub(ENTRY);
    try {
      await pi.say(`/obj open ${loadObjective(f.repo, key).slug}`);
      const own = room();
      await vi.waitFor(() =>
        expect(own.send("Remember this", "prompt")).resolves.toBeUndefined(),
      );
      await vi.waitFor(
        () => expect(screen()).toMatch(/Remember this[\s\S]*ok/),
        { interval: 20 },
      );
      const old = f.conversation(key);
      const pid = f.pid(key);
      // Refused while the turn is not over yet, by the session's own word.
      await vi.waitFor(
        async () => expect(await own.send("/new", "prompt")).toBeUndefined(),
        { interval: 20 },
      );
      expect(room()).toBe(own);
      expect(screen()).not.toContain("Remember this");
      await vi.waitFor(() => expect(f.pid(key)).not.toBe(pid), {
        interval: 20,
      });
      expect(alive(pid)).toBe(false);
      const file = f.conversation(key);
      expect(file).not.toBe(old);
      await vi.waitFor(
        async () =>
          expect(await own.send("Once more", "prompt")).toBeUndefined(),
        { interval: 20 },
      );
      await vi.waitFor(() => expect(screen()).toMatch(/Once more[\s\S]*ok/), {
        interval: 20,
      });
      expect(screen()).not.toContain("Remember this");
      expect(screen()).not.toContain("The session ended");
      const [before, after] = [old, file].map((at) =>
        fs.readFileSync(at, "utf8"),
      );
      expect([
        before.includes("Remember this"),
        before.includes("Once more"),
        after.includes("Remember this"),
        after.includes("Once more"),
      ]).toEqual([true, false, false, true]);
      // The hub's chat hears nothing of the swap.
      expect(pi.said()).toEqual([]);
      expect(pi.errors).toEqual([]);
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("names in a refusal only commands that work from where it is shown", async () => {
    // Both have an S1 that waits: what the refusal names must end A's.
    const [one, other] = [
      await f.objective("Refuse the first"),
      await f.objective("Leave the second"),
    ];
    const waits = (key: string) =>
      loadSpikes(f.repo, key).map(({ id, state }) => `${id} ${state}`);
    for (const key of [one, other]) {
      startSpike(f.repo, key, {
        question: "Does it stream?",
        minutes: 5,
        commit: "a".repeat(40),
        judge: true,
      });
      endSpike(f.repo, key, "S1", {
        state: "waiting",
        verdict: "yes",
        answer: "It does",
        tried: [],
        learned: [],
        limits: [],
        faked: [],
      });
    }
    const { slug } = loadObjective(f.repo, one);
    const pi = await hub(ENTRY);
    try {
      // Asked from the other objective's room, where it is refused.
      await pi.say(`/obj open ${other}`);
      const from = room();
      expect(from.send(`/obj archive ${slug}`, "prompt")).toBeUndefined();
      await vi.waitFor(() =>
        expect(pi.said().at(-1)).toMatch(/^Not archived: Spike S1 waits/),
      );
      const commands =
        pi
          .said()
          .at(-1)
          ?.match(/\/obj (?:open \S+|spike stop S\d+)/g) ?? [];
      expect(commands).toEqual([`/obj open ${slug}`, "/obj spike stop S1"]);
      // Each typed where the user is by then, in the order they are named.
      for (const command of commands) {
        if (command.startsWith("/obj open")) {
          expect(room().send(command, "prompt")).toBeUndefined();
          await vi.waitFor(() => expect(room()).not.toBe(from));
          await objectiveHost().get(f.repo, one)?.ready;
        }
        // A session that just started asks for it once more.
        else
          await vi.waitFor(async () =>
            expect(await room().send(command, "prompt")).toBeUndefined(),
          );
      }
      await vi.waitFor(() => expect(waits(one)).toEqual(["S1 done"]));
      expect(waits(other)).toEqual(["S1 waiting"]);
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("closes no session while something runs there unless told to stop it, and goes into none that another Pi has", async () => {
    const key = await f.objective("Build two files", true);
    const pi = await hub(ENTRY);
    try {
      await pi.say(`/obj open ${key}`);
      await vi.waitFor(
        () => expect(screen()).toContain("· waits for a prompt"),
        { interval: 50 },
      );
      const inside = room();
      await vi.waitFor(async () =>
        expect(await inside.send("/obj start", "prompt")).toBeUndefined(),
      );
      await vi.waitFor(() => expect(screen()).toContain("· building P1 of 2"), {
        interval: 100,
      });
      const pid = f.pid(key);
      leaveRoom();
      await pi.say(`/obj close ${key}`);
      expect(pi.said().at(-1)).toMatch(
        /^Not closed: the session of Build two files is running its build \(P1 of 2.*\)\.\n\/obj close build-two-files --stop stops that and closes it\. The conversation and what is done are kept, and \/obj start goes on with the build\.$/,
      );
      expect(alive(pid)).toBe(true);
      await pi.say(`/obj close --stop ${key}`);
      expect(pi.ui.confirm).not.toHaveBeenCalled();
      expect(alive(pid)).toBe(false);
      expect(pi.said().at(-1)).toMatch(
        /^Closed the session of Build two files, which stopped its build \(P1 of 2.*\)$/,
      );
      // As with /obj stop, what they had ordered begins nothing any more.
      expect(f.journal(key).slice(-2)).toEqual([
        "executor-stopped",
        "ahead-withdrawn",
      ]);
      await pi.say(`/obj close ${key}`);
      expect(pi.said().at(-1)).toBe("No session of Build two files runs");
      // The verbs that need an objective say where they work; status names one.
      await pi.say("/obj status build-two-files");
      expect(pi.said().at(-1)).toContain("Build two files");
      await pi.say("/obj start");
      expect(pi.said().at(-1)).toContain("Go into one with /obj open");
      const other = f.hub().open(key);
      await other.ready;
      await pi.say(`/obj open ${key}`);
      expect(pi.said().at(-1)).toContain(`pid ${f.pid(key)}`);
      expect(currentRoom()).toBeUndefined();
      await other.stop();
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("lets nothing wait of what ended once the user closed its session or archived it from the hub, or the hub opened it again", async () => {
    const key = await f.objective("Seal the socket");
    const { slug } = loadObjective(f.repo, key);
    // The context a mode has: its `ui` is the one a room holds.
    let ctx: ExtensionContext | undefined;
    const pi = await startPi({
      cwd: f.bare.main,
      mode: "tui",
      wire: (api) => {
        api.on("session_start", (_event, started) => {
          // As the editor's wiring has it heed a room.
          holdHubUI(started.ui);
          ctx = started;
        });
        wireOrca(api, { sessions: { entry: ENTRY, pi: PI } });
      },
    });
    /** What the list has of the objectives that wait. */
    const waits = () =>
      notifications()
        .filter(({ source }) => source === "objective")
        .map(({ name, reason }) => `${name}: ${reason}`)[0];
    const session = () => objectiveHost().get(f.repo, key) as ObjectiveSession;
    const open = () =>
      objectiveHost().open({
        repo: f.repo,
        key,
        hub: f.bare.main,
        logs: f.logs,
        entry: ENTRY,
        pi: PI,
      });
    /** A build its session ran ends: the hub hears of it with the next thing that session does. */
    const built = async () => {
      journal(f.repo, key, "executor-stopped", {
        executor: { kind: "loop" },
        reason: "Because failed",
        cause: "failed",
      });
      await session().control("bash", { command: "true" });
      expect(waits()).toBe(`${slug}: its build ended · Because failed`);
    };
    try {
      // The user is never in its room, and the `o` view is not open.
      await open().ready;
      await built();
      // They close its session from the hub: they have dealt with it. What
      // the stop itself runs into is said with the answer, whole.
      const closing = session();
      const stop = closing.stop.bind(closing);
      closing.stop = async () => {
        await stop();
        unreadOf(closing.notes).push({
          what: PROBLEM,
          says: "Commands it started\nmay still be running",
          level: "warning",
          unseen: true,
          at: Date.now(),
        });
      };
      await pi.say(`/obj close ${key}`);
      expect(pi.said().slice(-2)).toEqual([
        "Closed the session of Seal the socket",
        "Commands it started\nmay still be running",
      ]);
      expect(waits()).toBeUndefined();
      // It ends by itself, and the hub opens it again: it is up.
      await open().ready;
      process.kill(f.pid(key), "SIGKILL");
      await vi.waitFor(() =>
        expect(waits()).toMatch(new RegExp(`^${slug}: its session ended · `)),
      );
      f.expire(sessionLock(f.repo, key));
      await open().ready;
      expect(waits()).toBeUndefined();
      // They archive it from the hub: it can be neither opened nor seen.
      await built();
      await pi.say(`/obj archive ${slug}`);
      expect(loadObjective(f.repo, key).archive).toBeDefined();
      expect(waits()).toBeUndefined();
      // A problem of its stop that nobody was told, as when a reload
      // overtook the archive, still waits: it is all that does.
      unreadOf(session().notes).push(
        {
          what: "its build ended",
          says: "Because failed",
          level: "error",
          at: Date.now(),
        },
        {
          what: PROBLEM,
          says: "Commands it started\nmay still be running",
          level: "warning",
          unseen: true,
          at: Date.now(),
        },
      );
      refreshNotifications();
      expect(waits()).toBe(
        `${slug}: its session has a problem · Commands it started\nmay still be running`,
      );
      // Hiding the row takes the one problem it says: the one under it,
      // which no row said yet, shows next.
      unreadOf(session().notes).push({
        what: PROBLEM,
        says: "A later one",
        level: "warning",
        unseen: true,
        at: Date.now() + 1,
      });
      refreshNotifications();
      expect(waits()).toBe(`${slug}: its session has a problem · A later one`);
      notifications()
        .find(({ name }) => name === slug)
        ?.dismiss?.({} as ModeContext);
      expect(waits()).toBe(
        `${slug}: its session has a problem · Commands it started\nmay still be running`,
      );
      // It cannot be opened: opening its row goes back to the chat and says
      // there, whole and once, what the problem is and of which objective.
      const problem =
        "Seal the socket (archived): its session has a problem: Commands it started\nmay still be running";
      const opened = () => {
        const before = pi.said().length;
        const mode = {
          ctx,
          switchTo: vi.fn(() =>
            // Nothing is said while the list still covers the chat.
            expect(pi.said()).toHaveLength(before),
          ),
        } as unknown as ModeContext & { switchTo: ReturnType<typeof vi.fn> };
        const row = notifications().find(({ name }) => name === slug);
        expect(row?.open(mode)).toBeUndefined();
        expect(mode.switchTo).toHaveBeenCalledExactlyOnceWith("normal");
      };
      opened();
      expect(pi.said().at(-1)).toBe(problem);
      expect(waits()).toBeUndefined();
      // From the room of another objective, it is said in what they see there.
      const other = await f.objective("Fit the lid");
      await pi.say(`/obj open ${other}`);
      await (objectiveHost().get(f.repo, other) as ObjectiveSession).ready;
      unreadOf(session().notes).push({
        what: PROBLEM,
        says: "Commands it started\nmay still be running",
        level: "warning",
        unseen: true,
        at: Date.now(),
      });
      refreshNotifications();
      opened();
      await vi.waitFor(() =>
        expect(screen().replace(/\s+/g, " ")).toContain(
          `Hub: ${problem.replace(/\s+/g, " ")}`,
        ),
      );
      expect(waits()).toBeUndefined();
      leaveRoom();
      // The hub's model still hears of all of it.
      const { news, unread } = objectiveHost().notes(f.repo, key);
      expect(unread).toEqual([]);
      expect(news.map(({ what }) => what)).toEqual([
        "its build ended",
        "its session ended",
        "its build ended",
      ]);
      expect(currentRoom()).toBeUndefined();
    } finally {
      pi.ui.confirm.mockReset();
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });
  it("names the planning that closing would stop, and stops it only with --stop", async () => {
    const key = await f.objective("Plan for good", true);
    fs.rmSync(path.join(objectiveDir(f.repo, key), "plan.json"));
    const pi = await hub(ENTRY);
    try {
      await pi.say(`/obj open ${key}`);
      const session = objectiveHost().get(f.repo, key) as ObjectiveSession;
      await session.ready;
      leaveRoom();
      const plans = async (n: number) => {
        await session.fromUser(
          JSON.stringify([["obj_plan", { objective: key }]]),
        );
        await plansForGood(session, n);
        await vi.waitFor(() => expect(session.busy).toBe(false));
      };
      await plans(1);
      const [first] = session.beside;
      expect(session.beside).toEqual([
        { id: expect.any(String), what: "the planning" },
      ]);
      // Another pass is another thing.
      await session.fromUser("/obj stop");
      await vi.waitFor(() => expect(session.beside).toEqual([]));
      await plans(2);
      expect(session.beside[0].id).not.toBe(first.id);
      await pi.say(`/obj close ${key}`);
      expect(pi.said().at(-1)).toBe(
        "Not closed: the session of Plan for good is running the planning.\n/obj close plan-good --stop stops that and closes it. The conversation and what is done are kept.",
      );
      expect(session.over).toBe(false);
      await pi.say(`/obj close ${key} --stop`);
      expect(pi.ui.confirm).not.toHaveBeenCalled();
      expect(session.over).toBe(true);
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("goes out of another objective's room to the objective this conversation has loaded", async () => {
    // A terminal Pi in the worktree of an objective has that one loaded.
    const pi = await startPi({
      cwd: loadObjective(f.repo, b).worktree,
      mode: "tui",
      wire: (api) => wireOrca(api, { sessions: { entry: ENTRY, pi: PI } }),
    });
    try {
      expect(loadedObjective(f.repo)).toBe(b);
      await pi.say(`/obj open ${a}`);
      expect(path.basename(room().id)).toBe(a);
      // As an archive's refusal says to: what is typed next is that one's.
      await pi.say(`/obj open ${b}`);
      expect(currentRoom()).toBeUndefined();
      expect(loadedObjective(f.repo)).toBe(b);
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("names each build and command that closing would stop, whether or not its lock beats", async () => {
    const pi = await hub(ENTRY);
    const lock = executorLock(f.repo, a);
    const build = acquireOwnership(lock);
    // Its process lives and is only slow.
    f.expire(lock);
    try {
      await pi.say(`/obj open ${a}`);
      const session = objectiveHost().get(f.repo, a) as ObjectiveSession;
      await session.ready;
      leaveRoom();
      await pi.say(`/obj close ${a}`);
      expect(pi.said().at(-1)).toMatch(
        /^Not closed: the session of .* is running its build\b/,
      );
      expect(session.over).toBe(false);
      build.release();
      // A worktree that is still being set up: closing would cut the script off.
      const ready = session.state;
      session.state = { name: "provisioning" };
      await pi.say(`/obj close ${a}`);
      expect(pi.said().at(-1)).toMatch(
        /^Not closed: the session of .* is running the setup of its worktree\.\n\/obj close \S+ --stop stops that and closes it\./,
      );
      expect(session.over).toBe(false);
      session.state = ready;
      // Said already, while its Pi has not answered yet and the state lags.
      const heard = session as unknown as { said?: { name: string } };
      heard.said = { name: "provisioning" };
      await pi.say(`/obj close ${a}`);
      expect(pi.said().at(-1)).toMatch(
        /^Not closed: the session of .* is running the setup of its worktree\./,
      );
      heard.said = undefined;
      const command = session.control("bash", { command: "sleep 300" });
      command.catch(() => {});
      await vi.waitFor(async () => {
        await pi.say(`/obj close ${a}`);
        expect(pi.said().at(-1)).toMatch(
          /^Not closed: the session of .* is running !sleep 300\.\n\/obj close \S+ --stop stops that and closes it\. The conversation and what is done are kept\.$/,
        );
      });
      expect(session.over).toBe(false);
      await pi.say(`/obj close ${a} --stop`);
      expect(pi.said().at(-1)).toMatch(
        /^Closed the session of .*, which stopped !sleep 300$/,
      );
      expect(pi.ui.confirm).not.toHaveBeenCalled();
      expect(session.over).toBe(true);
    } finally {
      build.release();
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("goes into the session the host runs of the objective that is loaded here, as after a switch into its worktree", async () => {
    const key = await f.objective("Fit the hinge");
    const { worktree } = loadObjective(f.repo, key);
    const running = objectiveHost().open({
      repo: f.repo,
      key,
      hub: f.bare.main,
      logs: f.logs,
      entry: ENTRY,
      pi: PI,
    });
    await running.ready;
    // A Pi in its worktree has it loaded, to read: its session owns it.
    const pi = await startPi({
      cwd: worktree,
      mode: "tui",
      wire: (api) => wireOrca(api, { sessions: { entry: ENTRY, pi: PI } }),
    });
    try {
      expect(loadedObjective(f.repo)).toBe(key);
      await pi.say(`/obj open ${key}`);
      expect(currentRoom()?.id).toBe(objectiveDir(f.repo, key));
      // It ends by itself: what it left is in its room still, and that is
      // where opening it goes, not into this chat.
      leaveRoom();
      process.kill(f.pid(key), "SIGKILL");
      await running.ended.catch(() => {});
      await vi.waitFor(() =>
        expect(objectiveHost().notes(f.repo, key).unread).toHaveLength(1),
      );
      f.expire(sessionLock(f.repo, key));
      await pi.say(`/obj open ${key}`);
      expect(currentRoom()?.id).toBe(objectiveDir(f.repo, key));
      // Seen there, and no more: it is over only once the session that
      // going in starts is up.
      const next = objectiveHost().get(f.repo, key) as ObjectiveSession;
      const { unread } = objectiveHost().notes(f.repo, key);
      expect(unread).toMatchObject(
        next !== running && next.up
          ? []
          : [{ what: "its session ended", seen: true }],
      );
      await next.ready;
      await vi.waitFor(() => expect(unread).toEqual([]));
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("stays in the conversation that owns the objective, although the host keeps a session of it that was closed", async () => {
    const key = await f.objective("Hang the door");
    const { worktree } = loadObjective(f.repo, key);
    const closed = objectiveHost().open({
      repo: f.repo,
      key,
      hub: f.bare.main,
      logs: f.logs,
      entry: ENTRY,
      pi: PI,
    });
    await closed.ready;
    await closed.stop();
    // What it left that nobody read: an end, what the hub's model asked of it
    // in vain, and a problem of its stop.
    closed.lose("it was not told", "The message did not reach it");
    unreadOf(closed.notes).push(
      {
        what: "its build ended",
        says: "Because failed",
        level: "error",
        at: Date.now(),
      },
      {
        what: PROBLEM,
        says: "Commands it started may still be running",
        level: "warning",
        unseen: true,
        at: Date.now(),
      },
    );
    // A Pi in its worktree loads it and owns it: nobody else does.
    const pi = await startPi({
      cwd: worktree,
      mode: "tui",
      wire: (api) => wireOrca(api, { sessions: { entry: ENTRY, pi: PI } }),
    });
    try {
      expect(loadedObjective(f.repo)).toBe(key);
      expect(() => assertHeld(f.repo, key)).not.toThrow();
      await pi.say(`/obj open ${key}`);
      // No room, whose session could not start beside this one.
      expect(currentRoom()).toBeUndefined();
      expect(objectiveHost().get(f.repo, key)?.over).toBe(true);
      expect(loadedObjective(f.repo)).toBe(key);
      expect(() => assertHeld(f.repo, key)).not.toThrow();
      // Opened here, what was unread is read, and what nothing shows is
      // said as its room would say it; the hub's model still hears of it.
      expect(closed.notes.unread).toEqual([]);
      expect(pi.said()).toEqual(
        expect.arrayContaining([
          "it was not told: The message did not reach it",
          `${PROBLEM}: Commands it started may still be running`,
        ]),
      );
      expect(closed.notes.news.map(({ what }) => what)).toContain(
        "it was not told",
      );
    } finally {
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("ends a command quietly that a reload overtook, and the other sessions go on", async () => {
    const c = await f.objective("Go on");
    const pi = await hub(ENTRY);
    const lost: unknown[] = [];
    const lose = (error: unknown) => lost.push(error);
    process.on("unhandledRejection", lose);
    const give = (line: string) =>
      dispatch(
        "obj",
        line,
        targetOf(undefined, () => {}),
      );
    const hook = path.join(f.bare.commonDir, "hooks", "post-checkout");
    const gate = path.join(f.bare.root, "gate");
    try {
      for (const key of [a, c]) await pi.say(`/obj open ${key}`);
      leaveRoom();
      const [closed, other] = [a, c].map(
        (key) => objectiveHost().get(f.repo, key) as ObjectiveSession,
      );
      await Promise.all([closed.ready, other.ready]);
      const pid = f.pid(a);
      // Something ended there that the user has not looked at.
      unreadOf(closed.notes).push({
        what: "its build ended",
        says: "Stopped",
        level: "error",
        at: Date.now(),
      });
      // It takes its time to end.
      process.kill(pid, "SIGSTOP");
      give(`/obj close ${a}`);
      await vi.waitFor(() => expect(closed.over).toBe(true));
      await pi.runtime.session.reload();
      expect(alive(pid)).toBe(true);
      // The stop runs into something, and the hub that listens by now notes
      // it, beside what ended there meanwhile.
      unreadOf(closed.notes).push(
        {
          what: "its build ended",
          says: "Because failed",
          level: "error",
          at: Date.now(),
        },
        {
          what: PROBLEM,
          says: "Commands it started may still be running",
          level: "warning",
          unseen: true,
          at: Date.now(),
        },
      );
      process.kill(pid, "SIGCONT");
      await closed.ended;
      // They closed it: what ended waits no more, although the hub that was
      // asked is gone. That hub can say nothing, so the problem still waits.
      await vi.waitFor(() =>
        expect(closed.notes.unread).toMatchObject([{ what: PROBLEM }]),
      );
      closed.notes.unread.length = 0;
      // The worktree of a new one is still being added.
      const before = objectiveKeys(f.repo);
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(
        hook,
        `#!/bin/sh\ntouch '${gate}.at'\nuntil test -e '${gate}'; do sleep 0.02; done\n`,
        { mode: 0o755 },
      );
      give("/obj new Survive a reload");
      await vi.waitFor(() => expect(fs.existsSync(`${gate}.at`)).toBe(true));
      await pi.runtime.session.reload();
      fs.writeFileSync(gate, "");
      const added = await vi.waitFor(() => {
        const [key] = objectiveKeys(f.repo).filter((k) => !before.includes(k));
        expect(key).toBeDefined();
        return key;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(lost).toEqual([]);
      expect(pi.errors).toEqual([]);
      // What was made stays, and nothing was begun on it for a session gone.
      expect(currentRoom()).toBeUndefined();
      expect(fs.existsSync(sessionLock(f.repo, added))).toBe(false);
      expect(other.up).toBe(true);
      // The hub that took over works on.
      give(`/obj close ${c}`);
      await vi.waitFor(() =>
        expect(pi.said().at(-1)).toBe("Closed the session of Go on"),
      );
      // By itself, and not killed for taking too long.
      expect(other.state).toEqual({ name: "exited", reason: "Stopped" });
    } finally {
      process.off("unhandledRejection", lose);
      fs.writeFileSync(gate, "");
      fs.rmSync(hook, { force: true });
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("starts a new objective whenever it is first gone into", async () => {
    // Nobody goes into the first: that Orca hosts none.
    const entry = path.join(f.bare.main, "orca.ts");
    fs.writeFileSync(entry, "export default () => {};\n");
    let pi = await hub(entry);
    // Nor into the second: the user is typing by then.
    const editor = {
      insert() {},
      requestRender() {},
      atRest: () => false,
      covered: () => false,
      busy: () => undefined,
      reload() {},
      quit() {},
      open: () => false,
    };
    try {
      await pi.say("/obj new Cache answers");
      await pi.dispose();
      fs.rmSync(entry);
      pi = await hub(ENTRY);
      attachRoomHost(editor);
      const create = inRoom(() => pi.say("/obj new Retry uploads"));
      keyPressed();
      await create;
      expect(currentRoom()).toBeUndefined();
      detachRoomHost(editor);
      for (const slug of ["cache-answers", "retry-uploads"]) {
        await pi.say(`/obj open ${slug}`);
        await vi.waitFor(
          () => expect(screen()).toMatch(/Created · from the hub[\s\S]*ok/),
          { interval: 50 },
        );
      }
    } finally {
      detachRoomHost(editor);
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
      fs.rmSync(entry, { force: true });
    }
  });

  it("moves nobody who went on since they gave the command", async () => {
    const pi = await hub(ENTRY);
    const editor = {
      insert() {},
      requestRender() {},
      atRest: () => false,
      covered: () => false,
      busy: () => undefined,
      reload() {},
      quit() {},
      open: () => false,
    };
    attachRoomHost(editor);
    const give = async (command: string, then: () => void) => {
      const done = inRoom(() => pi.say(command));
      then();
      await done;
    };
    const missed =
      "You went on meanwhile, so Sort the list was not opened\n/obj open sort-list goes into it";
    try {
      // They typed, or went out of the objective they were in.
      await give("/obj open sort-list", keyPressed);
      expect([currentRoom(), pi.said().at(-1)]).toEqual([undefined, missed]);
      await give("/obj open stream-export", () => {});
      const { id } = room();
      await give("/obj open sort-list", leaveRoom);
      expect([currentRoom(), pi.said().at(-1)]).toEqual([undefined, missed]);
      expect(objectiveHost().get(f.repo, b)).toBeUndefined();
      // Nor is who types on taken out of one that is archived.
      await give("/obj new Drop it later", () => {});
      expect(room().id).not.toBe(id);
      const key = path.basename(room().id);
      pi.ui.confirm.mockResolvedValueOnce(true);
      await give(`/obj archive ${key}`, keyPressed);
      expect(loadObjective(f.repo, key).archive).toBeDefined();
      expect(path.basename(room().id)).toBe(key);
      expect(pi.said().join("\n")).toContain(
        "is archived: /hub goes to the hub",
      );
    } finally {
      detachRoomHost(editor);
      leaveRoom();
      await objectiveHost().stopAll(3000);
      await pi.dispose();
    }
  });

  it("says both ways forward where it can host none, and goes nowhere", async () => {
    // An Orca that an objective may change.
    const entry = path.join(f.bare.main, "orca.ts");
    fs.writeFileSync(entry, "export default () => {};\n");
    const pi = await hub(entry);
    try {
      await pi.say("/obj open sort-list");
      expect(currentRoom()).toBeUndefined();
      const said = pi.said().at(-1) ?? "";
      expect(said).toContain("start Pi with an Orca installed elsewhere");
      expect(said).toContain(`cd ${loadObjective(f.repo, b).worktree} && pi`);
      expect(objectiveHost().get(f.repo, b)).toBeUndefined();
    } finally {
      await pi.dispose();
      fs.rmSync(entry);
    }
  });
});
