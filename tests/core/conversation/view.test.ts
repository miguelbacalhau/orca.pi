import {
  initTheme,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Conversation,
  type ConversationView,
  type ConversationViewOptions,
  collectRenderers,
  createConversationView,
} from "../../../src/core/conversation/api.ts";
import { createTranscriptView } from "../../../src/core/subagents/api.ts";
import { FakeSession, follow, plain, settle, theme } from "./fixture.ts";

beforeAll(() => initTheme("dark"));

const views: ConversationView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  vi.useRealTimers();
});
function viewOf(
  conversation: Conversation,
  options: Partial<ConversationViewOptions> = {},
) {
  const view = createConversationView(conversation, {
    requestRender: () => {},
    ...options,
  });
  views.push(view);
  return view;
}
const text = (view: ConversationView, width = 80, height = 60) =>
  plain(view.render(width, height, theme)).join("\n");

/** One of everything, with something odd in each. */
async function everything() {
  const s = new FakeSession();
  const c = follow(s);
  await c.attach(s);
  const odd =
    "\x1b[2J\x1b[31mred\x1b[0m \x1b]0;title\x07\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\ 漢字 👩‍👩‍👧 \x9b5A\r\x08\ttab";
  s.user(`Question ${odd}`);
  s.user(
    `<skill name="review" location="/s/SKILL.md">\nReferences are relative to /s.\n\nBody\n</skill>\n\nAlso this`,
  );
  s.reply(
    `# Title ${odd}\n\n| a | b |\n|---|---|\n| 漢字漢字 | ${"w".repeat(90)} |\n\n\`\`\`ts\nconst a = 1;\n\`\`\``,
    ["c1", "bash", { command: `ls ${odd}`, timeout: 5 }],
    ["c2", "own", { path: odd }],
    ["c3", "edit", { path: 5, edits: "no" }],
    ["c4", "constructor", {}],
  );
  s.result("c1", "bash", `output ${odd}\n${"y".repeat(300)}`);
  s.result("c2", "own", `result ${odd}`);
  s.result("c3", "edit", odd);
  s.result("c4", "constructor", "fine");
  s.save("message", {
    message: {
      role: "bashExecution",
      command: `echo ${odd}`,
      output: `ran ${odd}`,
      exitCode: 2,
      timestamp: 77,
    },
  });
  s.message({ role: "custom", customType: "x", content: odd, display: true });
  s.save("custom", { customType: "mine", data: { text: "My entry" } });
  s.save("custom", { customType: "nobody's", data: { text: "Not drawn" } });
  s.save("branch_summary", { summary: `Left ${odd}`, fromId: "e1" });
  s.emit("extension_ui_request", {
    method: "notify",
    message: `Said ${odd}`,
    notifyType: "warning",
  });
  s.emit("queue_update", {
    steering: [`Later ${odd}`],
    followUp: ["Then\n\nmore rows"],
  });
  await c.refresh();
  return { s, c };
}
const renderers = collectRenderers(
  (pi) => {
    pi.registerEntryRenderer<{ text: string }>(
      "mine",
      (entry) => new Text(entry.data?.text ?? "", 1, 0),
    );
  },
  { own: { renderCall: () => new Text("OWN CALL", 0, 0) } },
);

describe("the view of a conversation", () => {
  it("draws a message of the user's as the extension's transformer has it", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    s.user("Typed and more");
    await c.refresh();
    const renderers = collectRenderers((registry) =>
      registry.registerMarkdownTransformer(
        (markdown) => markdown.replace(" and more", ""),
        { messageTypes: ["user"] },
      ),
    );
    const drawn = text(viewOf(c, { renderers }));
    expect(drawn).toContain("Typed");
    expect(drawn).not.toContain("and more");
  });

  it("draws calls in a row that join as one, until something comes between", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    let n = 0;
    const call = (text: string, said = "", isError = false) => {
      const id = `c${++n}`;
      s.reply(said, [id, "own", {}]);
      const content = [{ type: "text", text }];
      const result = { toolCallId: id, toolName: "own", isError, content };
      s.message({ role: "toolResult", ...result });
    };
    const view = viewOf(c, {
      renderers: collectRenderers(() => {}, {
        own: {
          renderCall: () => new Text("CALL", 0, 0),
          renderResult: ({ content }) =>
            new Text(
              content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
              0,
              0,
            ),
          join: (results) =>
            results.some(({ content }) => content[0]?.text === "alone")
              ? undefined
              : {
                  content: results.flatMap(({ content }) => content),
                  isError: false,
                },
        },
      }),
    });
    const rows = () =>
      text(view)
        .split("\n")
        .map((row) => row.trim())
        .filter(Boolean);
    call("one");
    expect(rows()).toEqual(["CALL", "one"]);
    call("two");
    call("three");
    expect(rows()).toEqual(["CALL", "one", "two", "three"]);
    call("bad", "", true);
    call("four");
    call("five", "Said between");
    call("six");
    call("alone");
    const all = [
      ...["CALL", "one", "two", "three", "CALL", "bad", "CALL", "four"],
      ...["Said between", "CALL", "five", "six", "CALL", "alone"],
    ];
    expect(rows()).toEqual(all);
    // Read later, it is the same.
    await c.refresh();
    expect(rows()).toEqual(all);
  });

  /** Calls of `own` in a row join, their results one after the other. */
  const joins = {
    renderers: collectRenderers(() => {}, {
      own: {
        renderCall: () => new Text("CALL", 0, 0),
        renderResult: ({ content }) =>
          new Text((content[0] as { text: string }).text, 0, 0),
        join: (results) => ({
          content: [
            {
              type: "text",
              text: results
                .map(({ content }) => (content[0] as { text: string }).text)
                .join("\n"),
            },
          ],
          details: undefined,
          isError: false,
        }),
      },
    }),
  };

  it("keeps a reader in place when the call at the top joins the one before", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c, joins);
    s.reply("", ["c1", "own", {}]);
    s.result("c1", "own", "one\n".repeat(20).trim());
    s.reply("", ["c2", "own", {}]);
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("text_start", 0);
    const words = Array.from({ length: 50 }, (_, i) => `a${i}`);
    s.delta("text_delta", 0, { delta: words.join("\n\n") });
    const seen = () =>
      plain(view.render(60, 12, theme)).map((row) => row.trim());
    seen();
    view.toStart();
    seen();
    // To where the second call is the top row.
    while (!seen()[0].includes("CALL") || seen().includes("one"))
      view.scrollBy(1);
    const at = seen().indexOf("a0");
    expect(at).toBeGreaterThan(0);
    s.result("c2", "own", "two");
    expect(seen().indexOf("a0")).toBe(at);
    expect(seen()).toContain("two");
    expect(view.following).toBe(false);
  });

  it("keeps a reader in place in a result that calls on both sides of it join at once", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c, joins);
    const rows = (name: string) =>
      Array.from({ length: 20 }, (_, i) => `${name}${i}`).join("\n");
    s.reply("", ["c1", "own", {}], ["c2", "own", {}], ["c3", "own", {}]);
    s.result("c2", "own", rows("b"));
    const seen = () =>
      plain(view.render(60, 12, theme)).map((row) => row.trim());
    seen();
    view.toStart();
    while (seen()[0] !== "b5") view.scrollBy(1);
    s.result("c1", "own", rows("a"));
    s.result("c3", "own", rows("c"));
    expect(seen()[0]).toBe("b5");
  });

  it("draws one of everything", async () => {
    const { c } = await everything();
    const out = text(viewOf(c, { renderers }), 80, 200);
    for (const part of [
      "Question red link",
      "[skill] review",
      "Also this",
      "Title red",
      " Shell    ls red",
      "OWN CALL",
      "constructor",
      "$ echo red",
      "(exit 2)",
      "My entry",
      "Warning: Said red",
      "Steering: Later red",
      "Follow-up: Then",
    ])
      expect(out).toContain(part);
    expect(out).not.toContain("Not drawn");
    // Of a queued message its first line, as in Pi.
    expect(out).not.toContain("more rows");
    // As in Pi: opened, a call shows what it hides.
    const view = viewOf(c, { renderers, toolsExpanded: true });
    expect(text(view, 80, 300)).toContain("Left red");
  });

  it.each([1, 2, 3, 7, 20, 41, 80, 200])(
    "fits %i columns and any height, and lets no sequence through",
    async (width) => {
      const { c } = await everything();
      for (const toolsExpanded of [false, true]) {
        const view = viewOf(c, { renderers, toolsExpanded });
        for (const height of [1, 2, 9, 400]) {
          const lines = view.render(width, height, theme);
          expect(lines).toHaveLength(height);
          for (const line of lines) {
            expect(visibleWidth(line)).toBeLessThanOrEqual(width);
            // Colors are all that is left, and links Pi made itself.
            const rest = line
              // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
              .replace(/\x1b\[[\d;:]*m|\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g, "");
            // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
            expect(rest).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
          }
        }
      }
    },
  );

  it("draws an entry whose renderer throws as that error", async () => {
    const { c } = await everything();
    const view = viewOf(c, {
      renderers: collectRenderers((pi) =>
        pi.registerEntryRenderer("mine", () => {
          throw new Error("Bad \x1b[2Jdata");
        }),
      ),
    });
    expect(text(view, 80, 200)).toContain("[mine] renderer failed: Bad data");
  });

  it("says which of its entries the last frame had a row of", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    for (let n = 0; n < 40; n++) s.user(`Message ${n}.`);
    const view = viewOf(c);
    const [first] = c.items;
    const last = c.items.at(-1);
    if (!first || !last) throw new Error("Nothing was said");
    // None was drawn yet.
    expect(view.drew(last)).toBe(false);
    text(view, 60, 12);
    expect([view.drew(first), view.drew(last)]).toEqual([false, true]);
    // At the end still, under a reply that fills the rows: it is not there.
    s.end(s.assistant("a\n\n".repeat(50)));
    await settle();
    expect(view.following).toBe(true);
    expect(text(view, 60, 12)).not.toContain("Message 39.");
    expect(view.drew(last)).toBe(false);
    view.toStart();
    text(view, 60, 12);
    expect([view.drew(first), view.drew(last)]).toEqual([true, false]);
    // The spacing around an entry alone is not the entry: at the top of a
    // frame that is scrolled, and of one that follows the end.
    const second = c.items[1];
    for (let rows = 0; rows < 8; rows++) {
      view.toStart();
      view.scrollBy(rows);
      const frame = text(view, 60, 6);
      expect(view.drew(first), `${rows} down`).toBe(
        frame.includes("Message 0."),
      );
      expect(view.drew(second)).toBe(frame.includes("Message 1."));
    }
    view.follow();
    const before = c.items.at(-2);
    if (!before) throw new Error("Nothing before the reply");
    const seen = new Set<boolean>();
    for (let height = 80; height < 120; height++) {
      const frame = text(view, 60, height);
      const there = frame.includes("Message 39.");
      expect(view.drew(before), `${height} high`).toBe(there);
      seen.add(there);
    }
    // On either side of where it comes into the frame.
    expect([...seen]).toEqual([false, true]);
  });

  it("follows the end, and stays in place once scrolled up", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    for (let n = 0; n < 40; n++) s.user(`Message ${n}.`);
    const view = viewOf(c);
    expect(text(view, 60, 12)).toContain("Message 39.");
    view.scrollBy(-30);
    const before = text(view, 60, 12);
    expect(view.following).toBe(false);
    expect(before).not.toContain("Message 39.");
    // A reply that streams, its end, and its entry move nothing.
    const reply = s.assistant("a\n\n".repeat(50));
    s.emit("message_start", { message: { ...reply, content: [] } });
    s.delta("text_start", 0);
    const rows = () => text(view, 60, 12).split("\n").slice(0, 9);
    for (let n = 0; n < 5; n++) {
      s.delta("text_delta", 0, { delta: "a\n\n".repeat(10) });
      expect(rows()).toEqual(before.split("\n").slice(0, 9));
    }
    s.end(reply);
    s.emit("turn_end");
    await settle();
    expect(rows()).toEqual(before.split("\n").slice(0, 9));
    view.toStart();
    expect(text(view, 60, 12)).toContain("Message 0.");
    view.scrollBy(100_000);
    expect(view.following).toBe(true);
    s.user("The last.");
    expect(text(view, 60, 12)).toContain("The last.");
  });

  it("keeps a reader in place inside a reply that streams", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("text_start", 0);
    const lines = (from: number) =>
      Array.from({ length: 100 }, (_, n) => `Line ${from + n}.\n\n`).join("");
    s.delta("text_delta", 0, { delta: lines(0) });
    const view = viewOf(c);
    view.render(60, 20, theme);
    view.scrollBy(-100);
    const before = text(view, 60, 20);
    s.delta("text_delta", 0, { delta: lines(100) });
    expect(text(view, 60, 20)).toBe(before);
    view.toStart();
    expect(text(view, 60, 20)).toContain("Line 0.");
  });

  it("draws again only what changed, and all of it in another theme", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    for (let n = 0; n < 5; n++)
      s.save("custom", { customType: "mine", data: { text: `${n}` } });
    await c.refresh();
    let drawn = 0;
    let made = 0;
    const view = viewOf(c, {
      renderers: collectRenderers((pi) =>
        pi.registerEntryRenderer("mine", () => {
          made++;
          return {
            invalidate() {},
            render: () => {
              drawn++;
              return ["x"];
            },
          };
        }),
      ),
    });
    // As Pi has it: one object, whatever the theme is.
    let red = "31";
    const inks = {
      ...theme,
      fg: (_: string, s: string) => `\x1b[${red}m${s}\x1b[39m`,
    } as unknown as Theme;
    view.render(60, 40, inks);
    expect([made, drawn]).toEqual([5, 5]);
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("text_start", 0);
    s.delta("text_delta", 0, { delta: "Hi" });
    view.render(60, 40, inks);
    expect([made, drawn]).toEqual([5, 5]);
    view.render(50, 40, inks);
    expect([made, drawn]).toEqual([5, 10]);
    red = "32";
    view.render(50, 40, inks);
    expect([made, drawn]).toEqual([10, 15]);
  });

  it("hides thinking as the hub does", async () => {
    const s = new FakeSession();
    s.message({
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "Hmm, sixteen" },
        { type: "text", text: "16" },
      ],
    });
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c);
    expect(text(view)).toContain("Hmm, sixteen");
    view.setHideThinking(true);
    // Hidden, it leaves nothing: no label, and no gap where it was.
    const shown = text(view).trimEnd().split("\n");
    expect(shown.join("\n")).not.toMatch(/Hmm, sixteen|Thinking/);
    // Its reply alone.
    expect(shown.filter((row) => row.trim())).toEqual([" 16"]);
    expect(shown[0]).toBe("");
    expect(shown[1]).toBe(" 16");
    view.setHideThinking(false);
    expect(text(view)).toContain("Hmm, sixteen");
  });

  it("keeps two rows under the chat, as Pi's status does: an empty one and what the session does, and nothing of its model", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c, { hideThinking: true });
    const rows = () => plain(view.render(80, 20, theme));
    // More than fits, so that a row less under the chat would show one more.
    for (let n = 1; n <= 30; n++) s.user(`Message ${n}`);
    await settle();
    const chat = () => rows().slice(0, -2);
    // Idle: both empty, so that nothing above moves when a turn begins.
    const idle = rows();
    expect(idle).toHaveLength(20);
    expect(idle.slice(-2).map((row) => row.trim())).toEqual(["", ""]);
    const before = chat();
    expect(before.some((row) => row.includes("Message 30"))).toBe(true);
    expect(before.some((row) => /Message 1\s*$/.test(row))).toBe(false);
    s.run(true);
    const working = rows();
    expect(working).toHaveLength(20);
    expect(working.at(-2)?.trim()).toBe("");
    expect(working.at(-1)).toMatch(/^ \S Working\s*$/);
    expect(chat()).toEqual(before);
    s.run(false);
    await settle();
    expect(
      rows()
        .slice(-2)
        .map((row) => row.trim()),
    ).toEqual(["", ""]);
    expect(chat()).toEqual(before);
    s.run(true);
    // What it runs is the footer's to say.
    expect(c.facts?.model).toBe("scripted");
    expect(working.join("\n")).not.toContain("scripted");
    // The row is the activity's alone, a column in from either side.
    s.message({
      ...s.assistant(""),
      content: [{ type: "thinking", thinking: "long ".repeat(40) }],
    });
    expect(visibleWidth((rows().at(-1) ?? "").trimEnd())).toBe(79);
  });

  it("says the current thought on its working row while thinking is hidden", async () => {
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c, { hideThinking: true });
    const dock = () => text(view).trimEnd().split("\n").at(-1) ?? "";
    const thinks = (thinking: string, ...calls: [string, string, object][]) =>
      s.message({
        ...s.assistant("", ...calls),
        content: [
          { type: "thinking", thinking },
          ...(s.assistant("", ...calls).content as object[]),
        ],
      });
    s.user("Go");
    s.run(true);
    expect(dock()).toMatch(/Working/);
    thinks("**Reading**\n\nThe branches first", [
      "c1",
      "bash",
      { command: "ls" },
    ]);
    // It stays while the tools run, and the next one takes its place.
    expect(dock()).toMatch(/^ . The branches first/);
    expect(text(view)).not.toContain("Reading");
    s.result("c1", "bash", "ok");
    expect(dock()).toMatch(/The branches first/);
    thinks(`Now the ${"long ".repeat(40)}tail`);
    expect(dock()).toMatch(/Now the long/);
    expect(visibleWidth(dock())).toBeLessThanOrEqual(80);
    // Shown in the chat, it is not said twice.
    view.setHideThinking(false);
    expect(dock()).not.toMatch(/Now the/);
    view.setHideThinking(true);
    // The next reply does not begin with the last one's thought, and the end leaves none.
    s.user("More");
    expect(dock()).not.toMatch(/Now the/);
    thinks("Last");
    expect(dock()).toMatch(/Last/);
    // A reply that failed is tried again: its thought is not the new one's.
    s.message({
      ...s.assistant(""),
      stopReason: "error",
      errorMessage: "Overloaded",
      content: [{ type: "thinking", thinking: "Of the failed one" }],
    });
    expect(dock()).not.toMatch(/Of the failed one/);
    // A provider may give the thinking whole only as it ends.
    const reply = s.assistant("Then");
    s.emit("message_start", { message: { ...reply, content: [] } });
    s.delta("thinking_start", 0);
    s.delta("thinking_delta", 0, { delta: "Half" });
    expect(dock()).toMatch(/Half/);
    s.delta("thinking_end", 0, { content: "Half\n\nThe whole of it" });
    expect(dock()).toMatch(/The whole of it/);
    // Also one whose start this room missed.
    s.delta("thinking_end", 1, { content: "Heard at its end only" });
    expect(dock()).toMatch(/Heard at its end only/);
    s.end(reply);
    s.run(false);
    await settle();
    expect(dock()).not.toMatch(/Last|Working|whole/);
  });

  it("spins only while the session works and someone looks, and leaves no timer", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
    });
    const s = new FakeSession();
    const c = follow(s);
    await c.attach(s);
    const frames = vi.fn();
    const view = viewOf(c, { requestRender: frames });
    view.render(60, 20, theme);
    expect(vi.getTimerCount()).toBe(0);
    s.run(true);
    s.reply("", ["c1", "bash", { command: "sleep 9" }]);
    const call = { toolCallId: "c1", toolName: "bash", args: {} };
    s.emit("tool_execution_start", call);
    s.emit("tool_execution_update", {
      ...call,
      partialResult: { content: [{ type: "text", text: "zz" }] },
    });
    expect(text(view)).toMatch(/Working · bash/);
    vi.advanceTimersByTime(100);
    expect(frames).toHaveBeenCalled();
    text(view);
    // The command's row counts its seconds: that ends with the view too.
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(view.render(10, 3, theme).map((l) => l.trim())).toEqual([
      "",
      "",
      "",
    ]);
  });

  it("ends the timer of a command that is over out of view", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"],
    });
    const s = new FakeSession();
    const c = follow(s);
    for (let n = 0; n < 40; n++) s.user(`Message ${n}`);
    await c.attach(s);
    s.running = true;
    const view = viewOf(c);
    s.reply("", ["c1", "bash", { command: "sleep 9" }]);
    const call = { toolCallId: "c1", toolName: "bash", args: {} };
    s.emit("tool_execution_start", call);
    s.emit("tool_execution_update", {
      ...call,
      partialResult: { content: [{ type: "text", text: "zz" }] },
    });
    view.render(60, 20, theme);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.toStart();
    s.result("c1", "bash", "done");
    expect(text(view, 60, 20)).not.toContain("sleep");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says what waits and what runs in one row each", async () => {
    const s = new FakeSession();
    s.pending = 3;
    const c = follow(s);
    await c.attach(s);
    s.run(true);
    s.emit("tool_execution_start", { toolCallId: "a", toolName: "read\nxx" });
    const view = viewOf(c);
    expect(text(view)).toContain("3 queued");
    expect(text(view)).toContain("Working · read xx");
    s.emit("queue_update", { steering: [], followUp: [] });
    expect(text(view)).not.toContain("queued");
  });

  it("stays quick in a long conversation", async () => {
    const s = new FakeSession();
    for (let n = 0; n < 500; n++) {
      s.user(`Question ${n}`);
      s.reply(`Some **words** about \`${n}\`.\n\n- one\n- two`, [
        `c${n}`,
        "read",
        { path: "a.ts" },
      ]);
      s.result(`c${n}`, "read", "line\n".repeat(50));
      s.reply("Done");
    }
    const c = follow(s);
    await c.attach(s);
    const view = viewOf(c);
    const timed = (act: () => void) => {
      const start = performance.now();
      act();
      return performance.now() - start;
    };
    const frame = () => view.render(120, 50, theme);
    const first = timed(frame);
    s.emit("message_start", { message: { role: "assistant", content: [] } });
    s.delta("text_start", 0);
    const updates = Array.from({ length: 50 }, () =>
      timed(() => {
        s.delta("text_delta", 0, { delta: "some more words " });
        frame();
      }),
    ).sort((a, b) => a - b);
    // A regression to drawing all of it takes hundreds.
    expect(first).toBeLessThan(250);
    expect(updates[25]).toBeLessThan(25);
    if (process.env.MEASURE) {
      const top = timed(() => {
        view.toStart();
        frame();
      });
      const all = timed(() => {
        for (let n = 0; n < 400; n++) {
          view.scrollBy(25);
          frame();
        }
      });
      console.log({
        first,
        update: updates[25],
        worst: updates[49],
        top,
        all,
        saved: s.entriesSaved.length,
      });
    }
  });

  describe("the shell calls of a reply", () => {
    const ran = (
      s: FakeSession,
      id: string,
      command: string,
      failed = false,
    ) => {
      s.reply("", [id, "bash", { command }]);
      s.message({
        role: "toolResult",
        toolCallId: id,
        toolName: "bash",
        isError: failed,
        content: [{ type: "text", text: `out of ${command}` }],
      });
    };
    const shell = (view: ConversationView, height = 60) =>
      plain(view.render(80, height, theme))
        .map((row) => row.trim())
        .filter((row) => row.startsWith("Shell"));

    it("are one row that counts them, over text and other rows, and one per reply", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      const view = viewOf(c, { renderers });
      s.user("Go");
      s.run(true);
      ran(s, "c1", "git status");
      expect(shell(view)).toEqual(["Shell    git status"]);
      s.reply("Looking on");
      ran(s, "c2", "false", true);
      s.reply("", ["o1", "own", {}]);
      s.result("o1", "own", "Own result");
      ran(s, "c3", "git log");
      expect(shell(view)).toEqual(["Shell  … 3 commands so far · git log"]);
      // The calls that draw nothing take no space either: two rows less each.
      const height = () =>
        plain(view.render(80, 200, theme)).findLastIndex((row) =>
          row.includes("Shell "),
        );
      expect(height()).toBeGreaterThan(0);
      const before = height();
      ran(s, "c7", "date");
      expect(height()).toBe(before);
      s.run(false);
      await settle();
      expect(shell(view)).toEqual(["Shell    4 commands · 1 failed"]);
      // A message in the middle of a reply parts it, shown or not.
      s.user("And");
      ran(s, "c4", "ls");
      s.message({
        role: "custom",
        customType: "x",
        content: "Hidden",
        display: false,
      });
      ran(s, "c5", "pwd");
      ran(s, "c6", "date");
      expect(shell(view)).toEqual([
        "Shell    4 commands · 1 failed",
        "Shell    ls",
        "Shell    2 commands",
      ]);
      // Read later, it is the same.
      const fresh = new Conversation({ cwd: c.cwd, onChange: () => {} });
      await fresh.attach(s);
      expect(shell(viewOf(fresh, { renderers }))).toEqual(shell(view));
      // Opened, every command is there with what it printed.
      view.setToolsExpanded(true);
      const open = text(view, 80, 300);
      for (const command of [
        "git status",
        "false",
        "git log",
        "ls",
        "pwd",
        "date",
      ])
        expect(open).toContain(`out of ${command}`);
      expect(shell(view, 300)).toHaveLength(7);
    });

    it("leave a call that the shell's rows cannot draw a row of its own", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      const view = viewOf(c, { renderers });
      s.user("Go");
      ran(s, "c1", "git status");
      ran(s, "c2", "git log");
      // Cut off before its arguments came.
      s.message({
        ...s.assistant("", ["c3", "bash", {}]),
        stopReason: "aborted",
      });
      const rows = text(view);
      expect(rows).toContain("Shell    2 commands");
      expect(rows).toContain("bash");
      // Nor one whose arguments the tool cannot take, on the first frame that has it.
      const other = new FakeSession();
      const d = follow(other);
      await d.attach(other);
      other.user("Go");
      ran(other, "c1", "git status");
      ran(other, "c2", "git log");
      ran(other, "c3", "bad");
      other.reply("", ["c4", "bash", { command: "bad", timeout: "oops" }]);
      expect(shell(viewOf(d, { renderers }))).toEqual(["Shell    3 commands"]);
    });

    it("take a call as Pi does before it runs: a number as text, a null for what was left out", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      const view = viewOf(c, { renderers });
      s.user("Go");
      ran(s, "c1", "git status");
      s.reply("", ["c2", "bash", { command: "ls", timeout: null }]);
      s.result("c2", "bash", "ok");
      s.reply("", ["c3", "bash", { command: "pwd", timeout: "30" }]);
      s.result("c3", "bash", "ok");
      expect(shell(view)).toEqual(["Shell    3 commands"]);
    });

    it("count a call that streams before its command is there", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      const view = viewOf(c, { renderers });
      s.user("Go");
      s.run(true);
      ran(s, "c1", "a");
      ran(s, "c2", "b");
      expect(shell(view)).toEqual(["Shell  … 2 commands so far · b"]);
      const reply = s.assistant("", ["c3", "bash", { command: "c" }]);
      s.emit("message_start", { message: { ...reply, content: [] } });
      s.delta("toolcall_start", 0, { id: "c3", toolName: "bash" });
      // One row on every frame, never a second one without a command.
      expect(shell(view)).toEqual(["Shell  … 3 commands so far"]);
      s.delta("toolcall_delta", 0, { delta: '{"command":"c"}' });
      expect(shell(view)).toHaveLength(1);
      s.delta("toolcall_end", 0, { toolCall: (reply.content as object[])[0] });
      expect(shell(view)).toEqual(["Shell  … 3 commands so far · c"]);
      s.end(reply);
      expect(shell(view)).toEqual(["Shell  … 3 commands so far · c"]);
    });

    it("make no rows for the calls of a long reply that draw nothing", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      s.user("Go");
      for (let n = 0; n < 50; n++) ran(s, `c${n}`, `echo ${n}`);
      const made = vi.spyOn(ToolExecutionComponent.prototype, "updateResult");
      const view = viewOf(c, { renderers });
      const rows = plain(view.render(80, 40, theme)).join("\n");
      expect(rows).toContain("Shell    50 commands");
      expect(made.mock.calls.length).toBeLessThan(5);
      // Scrolled up too, where the rows are measured from where the reader is.
      view.scrollBy(-1);
      view.render(80, 40, theme);
      view.toStart();
      view.render(80, 40, theme);
      expect(made.mock.calls.length).toBeLessThan(5);
      view.follow();
      // Opened, each is made and drawn.
      view.setToolsExpanded(true);
      expect(plain(view.render(80, 400, theme)).join("\n")).toContain("echo 3");
      expect(made.mock.calls.length).toBeGreaterThan(40);
      made.mockRestore();
    });

    it("are apart from the files it read, which share a row of their own", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      const view = viewOf(c, { renderers });
      const rows = () =>
        plain(view.render(80, 60, theme))
          .map((row) => row.trim())
          .filter((row) => /^(Shell|Read|Skill)/.test(row));
      const read = (id: string, path: string) => {
        s.reply("", [id, "read", { path }]);
        s.result(id, "read", `text of ${path}`);
      };
      s.user("Go");
      s.run(true);
      read("r1", "src/a.ts");
      ran(s, "c1", "ls");
      read("r2", ".claude/skills/trk/SKILL.md");
      read("r3", "src/b.ts");
      ran(s, "c2", "pwd");
      expect(rows()).toEqual([
        "Skill    Loaded trk",
        "Read   … 2 reads so far · src/b.ts",
        "Shell  … 2 commands so far · pwd",
      ]);
      s.run(false);
      await settle();
      expect(rows()).toEqual([
        "Skill    Loaded trk",
        "Read     2 reads",
        "Shell    2 commands",
      ]);
      s.user("And");
      read("r4", "notes.md");
      expect(rows().slice(-1)).toEqual(["Read     notes.md"]);
      view.setToolsExpanded(true);
      const open = text(view, 80, 300);
      for (const file of ["src/a.ts", "src/b.ts", "notes.md"])
        expect(open).toContain(`text of ${file}`);
    });

    it("asks once a frame whether the session works, however many calls there are", async () => {
      const s = new FakeSession();
      const c = follow(s);
      await c.attach(s);
      s.user("Go");
      for (let n = 0; n < 30; n++) ran(s, `c${n}`, `echo ${n}`);
      let asked = 0;
      const view = createTranscriptView(
        { cwd: c.cwd, transcript: { entries: c.items as never } },
        {
          requestRender: () => {},
          chat: true,
          replying: () => {
            asked++;
            return true;
          },
        },
      );
      view.render(80, 40, theme);
      const first = asked;
      view.render(80, 40, theme);
      // Once for each walk over the entries, of which a frame makes a few.
      expect(asked - first).toBeLessThan(5);
      view.dispose();
    });
  });
});
