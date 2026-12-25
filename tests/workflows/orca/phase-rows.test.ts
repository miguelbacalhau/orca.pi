import {
  initTheme,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { createConversationView } from "../../../src/core/conversation/api.ts";
import { EntryFeed } from "../../../src/core/shell/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
import {
  headlineOnly,
  OBJ_NOTICE,
  objectiveLines,
} from "../../../src/workflows/orca/notice.ts";
import {
  objectiveNotice,
  PhaseRows,
} from "../../../src/workflows/orca/phase-rows.ts";
import {
  theme as bare,
  FakeSession,
  follow,
  plain,
} from "../../core/conversation/fixture.ts";

/** The fixture's theme, with the one more thing a chip asks of it. */
const theme = {
  ...bare,
  style: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;

beforeAll(() => initTheme("dark"));

const done = (n: number) =>
  objectiveLines.phaseDone({ id: `P${n}`, title: `Phase ${n}` }, `c0ffee${n}`);
const blocked = objectiveLines.phaseBlocked(
  { id: "P5", title: "Phase 5" },
  "D3",
  "Which port?",
);

/** A session's chat as Pi keeps it, and the rows Pi makes for its entries. */
function chat() {
  const entries: SessionEntry[] = [];
  let leaf: string | null = null;
  const rows = new PhaseRows();
  const feed = new EntryFeed(rows);
  rows.feed = feed;
  feed.attach({
    getLeafId: () => leaf,
    getEntry: (id) => entries.find((entry) => entry.id === id),
    buildContextEntries: () => entries,
  });
  const render = objectiveNotice(rows);
  /** As Pi's own component for an entry: an empty row above what is drawn, or nothing. */
  const component = (entry: SessionEntry, expanded = false) =>
    render(entry as never, { expanded } as never, theme);
  const lines = (drawn: Component | undefined) =>
    drawn ? ["", ...plain(drawn.render(80)).map((row) => row.trimEnd())] : [];
  const made: { entry: SessionEntry; drawn: Component | undefined }[] = [];
  const save = (fields: object) => {
    const id = `e${entries.length + 1}`;
    const entry = {
      id,
      parentId: leaf,
      timestamp: "2026-01-01T00:00:00.000Z",
      ...fields,
    } as SessionEntry;
    entries.push(entry);
    leaf = id;
    return entry;
  };
  return {
    rows,
    feed,
    notice(
      text: string,
      level = "success",
      customType = OBJ_NOTICE,
      more: object = {},
    ) {
      const entry = save({
        type: "custom",
        customType,
        data: { ...more, level, text },
      });
      made.push({ entry, drawn: component(entry) });
    },
    /** A decision of a build, as `tellDecision` writes it. */
    decided(
      id: string,
      text = `${id} · P1: Repair once more · A round is left`,
    ) {
      this.notice(text, "info", OBJ_NOTICE, { decision: id });
    },
    /** What the model does by itself: a reply with a call, and its result. */
    reply: () => {
      save({ type: "message", message: { role: "assistant", content: [] } });
      save({ type: "message", message: { role: "toolResult", content: [] } });
    },
    system: () =>
      save({ type: "message", message: { role: "system", content: "" } }),
    /** A message of ours that is put to the model, shown or not. */
    put: (display: boolean) =>
      save({ type: "custom_message", customType: "orca:decision", display }),
    record: (customType = "x:state") =>
      save({ type: "custom", customType, data: { n: 1 } }),
    user: () =>
      save({ type: "message", message: { role: "user", content: "Go" } }),
    /** Every row of the chat, as it is drawn now; opened, Pi makes each anew. */
    drawn: (expanded = false) =>
      made.flatMap((each) =>
        lines(expanded ? component(each.entry, true) : each.drawn),
      ),
    /** The same chat made anew, as a reload makes it. */
    again: () => made.flatMap(({ entry }) => lines(component(entry))),
  };
}

describe("a build's finished phases in Pi's chat", () => {
  it("are one row that grows where it stands, and take no other space", () => {
    const c = chat();
    c.notice(done(2));
    expect(c.drawn()).toEqual([
      "",
      "  OBJECTIVE  ✓ P2 done · c0ffee2 · Phase 2",
    ]);
    c.notice(done(3));
    c.record();
    c.notice(done(4));
    expect(c.drawn()).toEqual(["", "  OBJECTIVE  ✓ P2–P4 done"]);
    // Opened, each is there with its commit.
    expect(c.drawn(true)).toEqual([
      "",
      "  OBJECTIVE  ✓ P2–P4 done",
      "               P2 done · c0ffee2 · Phase 2",
      "               P3 done · c0ffee3 · Phase 3",
      "               P4 done · c0ffee4 · Phase 4",
    ]);
    // Made anew, it is the same chat.
    expect(c.again()).toEqual(c.drawn());
  });

  it("are parted by whatever else the chat shows, and a blocked phase keeps its line", () => {
    const c = chat();
    c.notice(done(2));
    c.notice(done(3));
    c.notice(blocked, "warning");
    c.notice(done(6));
    c.notice(done(8));
    c.user();
    c.notice(done(9));
    // A plan put to the user is drawn too.
    c.record("orca:document");
    c.notice(done(11));
    c.notice("Pull request opened", "success", "github:notice");
    c.notice(done(10));
    const rows = c.drawn().filter((row) => row.includes("OBJECTIVE"));
    expect(rows).toEqual([
      "  OBJECTIVE  ✓ P2–P3 done",
      "  OBJECTIVE  ! P5 blocked on D3 · Phase 5",
      "  OBJECTIVE  ✓ P6, P8 done",
      "  OBJECTIVE  ✓ P9 done · c0ffee9 · Phase 9",
      "  OBJECTIVE  ✓ P11 done · c0ffee11 · Phase 11",
      // Another's notice, which this chat draws with the one renderer it has.
      "  OBJECTIVE  ✓ Pull request opened",
      "  OBJECTIVE  ✓ P10 done · c0ffee10 · Phase 10",
    ]);
    expect(c.again()).toEqual(c.drawn());
  });

  it("reads only what is new, and costs a frame one comparison", () => {
    const c = chat();
    for (let n = 1; n <= 50; n++) c.notice(done(n));
    let looked = 0;
    const session = {
      getLeafId: () => "e50",
      getEntry: () => {
        looked++;
        return undefined;
      },
      buildContextEntries: () => {
        looked++;
        return [];
      },
    };
    c.feed.attach(session);
    c.drawn();
    const first = looked;
    c.drawn();
    c.drawn();
    expect(looked).toBe(first);
  });
});

describe("a build's decisions in Pi's chat", () => {
  it("are counted in the row of the finished phases, across what the model does to decide", () => {
    const c = chat();
    c.notice(done(1));
    c.notice(done(2));
    // The conversation decides in a turn of its own, which nobody is shown the cause of.
    c.put(false);
    c.reply();
    // Pi draws nothing for a system prompt it saved meanwhile.
    c.system();
    c.decided("D4");
    c.reply();
    c.notice(done(3));
    c.decided("D5", "D5: Final acceptance after P3 failed → Add a fix phase");
    expect(c.drawn()).toEqual(["", "  OBJECTIVE  ✓ P1–P3 done · 2 decided"]);
    expect(c.drawn(true)).toEqual([
      "",
      "  OBJECTIVE  ✓ P1–P3 done · 2 decided",
      "               P1 done · c0ffee1 · Phase 1",
      "               P2 done · c0ffee2 · Phase 2",
      "               D4 · P1: Repair once more · A round is left",
      "               P3 done · c0ffee3 · Phase 3",
      "               D5: Final acceptance after P3 failed → Add a fix phase",
    ]);
    expect(c.again()).toEqual(c.drawn());
  });

  it("are a row of their own before the first finished phase, which then joins it", () => {
    const c = chat();
    c.decided("D4");
    expect(c.drawn()).toEqual(["", "  OBJECTIVE  1 decided"]);
    expect(c.drawn(true)).toEqual([
      "",
      "  OBJECTIVE  1 decided",
      "             D4 · P1: Repair once more · A round is left",
    ]);
    c.decided("D5");
    expect(c.drawn()).toEqual(["", "  OBJECTIVE  2 decided"]);
    c.notice(done(1));
    expect(c.drawn()).toEqual(["", "  OBJECTIVE  ✓ P1 done · 2 decided"]);
    expect(c.again()).toEqual(c.drawn());
  });

  it("begin another row after whatever is put before the user", () => {
    const c = chat();
    c.notice(done(1));
    c.decided("D4");
    c.user();
    c.decided("D5");
    c.notice(done(2));
    // A message of ours that is shown parts them as the user's does.
    c.put(true);
    c.notice(done(3));
    c.notice(blocked, "warning");
    c.decided("D6");
    expect(c.drawn().filter((row) => row.includes("OBJECTIVE"))).toEqual([
      "  OBJECTIVE  ✓ P1 done · 1 decided",
      "  OBJECTIVE  ✓ P2 done · 1 decided",
      "  OBJECTIVE  ✓ P3 done · c0ffee3 · Phase 3",
      "  OBJECTIVE  ! P5 blocked on D3 · Phase 5",
      "  OBJECTIVE  1 decided",
    ]);
    expect(c.again()).toEqual(c.drawn());
  });

  it("draw as they did where an older session told one without saying that it is one", () => {
    const c = chat();
    c.notice(done(1));
    c.notice("D4 · P1: Repair once more · A round is left", "info");
    c.notice(done(2));
    expect(c.drawn().filter((row) => row.includes("OBJECTIVE"))).toEqual([
      "  OBJECTIVE  ✓ P1 done · c0ffee1 · Phase 1",
      "  OBJECTIVE  D4 · P1: Repair once more · A round is left",
      "  OBJECTIVE  ✓ P2 done · c0ffee2 · Phase 2",
    ]);
  });
});

describe("a notice that says less until it is opened", () => {
  it("is its first line for a plan, with the phases when opened, and whole in an older session", () => {
    const c = chat();
    const plan = objectiveLines.planInstalled(
      "Two files",
      2,
      [
        { id: "P1", title: "Create a" },
        { id: "P2", title: "Create b" },
      ],
      true,
    );
    c.notice(plan, "success", OBJ_NOTICE, headlineOnly(plan));
    expect(c.drawn()).toEqual([
      "",
      "  OBJECTIVE  ✓ Building plan 2 · 2 phases · Two files",
    ]);
    expect(c.drawn(true)).toEqual([
      "",
      "  OBJECTIVE  ✓ Building plan 2 · 2 phases · Two files",
      "               P1 Create a · P2 Create b",
    ]);
    // One that was only saved, written before rows closed.
    const saved = objectiveLines.planInstalled("Two files", 1, [
      { id: "P1", title: "Create a" },
    ]);
    expect(headlineOnly("One line")).toEqual({});
    c.notice(saved);
    expect(c.drawn().slice(2)).toEqual([
      "",
      "  OBJECTIVE  ✓ Plan 1 installed · 1 phase · Two files",
      "               P1 Create a",
    ]);
  });
});

describe("a build's finished phases in an objective's room", () => {
  it("are one row in the place of the first, and nobody who reads there is moved", async () => {
    const session = new FakeSession();
    const c = follow(session);
    await c.attach(session);
    const view = createConversationView(c, {
      requestRender: () => {},
      renderers: objectiveRenderers(),
    });
    const notice = (text: string, level = "success") =>
      session.save("custom", {
        customType: OBJ_NOTICE,
        data: { level, text },
      });
    const rows = () =>
      plain(view.render(80, 30, theme))
        .map((row) => row.trim())
        .filter((row) => row.includes("OBJECTIVE"));
    session.user("Go");
    notice(done(1));
    await c.refresh();
    expect(rows()).toEqual(["OBJECTIVE  ✓ P1 done · c0ffee1 · Phase 1"]);
    notice(done(2));
    session.save("custom", { customType: "x:state", data: {} });
    notice(done(3));
    notice(blocked, "warning");
    notice(done(6));
    await c.refresh();
    expect(rows()).toEqual([
      "OBJECTIVE  ✓ P1–P3 done",
      "OBJECTIVE  ! P5 blocked on D3 · Phase 5",
      "OBJECTIVE  ✓ P6 done · c0ffee6 · Phase 6",
    ]);
    // No row is kept for those that draw nothing.
    const all = plain(view.render(80, 30, theme)).map((row) => row.trim());
    const at = all.indexOf("OBJECTIVE  ✓ P1–P3 done");
    expect(all.slice(at, at + 3)).toEqual([
      "OBJECTIVE  ✓ P1–P3 done",
      "",
      "OBJECTIVE  ! P5 blocked on D3 · Phase 5",
    ]);
    view.setToolsExpanded(true);
    const open = plain(view.render(80, 30, theme)).join("\n");
    for (const n of [1, 2, 3]) expect(open).toContain(done(n));
    view.dispose();
  });

  it("are one row with the build's decisions, across the turns that decide them", async () => {
    const session = new FakeSession();
    const c = follow(session);
    await c.attach(session);
    const view = createConversationView(c, {
      requestRender: () => {},
      renderers: objectiveRenderers(),
    });
    const notice = (text: string, level = "success", more: object = {}) =>
      session.save("custom", {
        customType: OBJ_NOTICE,
        data: { ...more, level, text },
      });
    const decided = (id: string) =>
      notice(`${id} · P1: Repair once more`, "info", { decision: id });
    const rows = () =>
      plain(view.render(80, 40, theme))
        .map((row) => row.trim())
        .filter((row) => row.includes("OBJECTIVE"));
    session.user("Go");
    decided("D1");
    await c.refresh();
    // Alone it says only that something was decided.
    expect(rows()).toEqual(["OBJECTIVE  1 decided"]);
    notice(done(1));
    // A message put to the model that shows nothing, and its turn.
    session.message({
      role: "custom",
      customType: "orca:decision",
      content: "Decide",
      display: false,
    });
    session.reply("", ["c1", "bash", { command: "git log" }]);
    session.result("c1", "bash", "one commit");
    decided("D2");
    session.reply("Decided.");
    notice(done(2));
    await c.refresh();
    expect(rows()).toEqual(["OBJECTIVE  ✓ P1–P2 done · 2 decided"]);
    // What is put before the user begins another.
    session.user("How far is it?");
    notice(done(3));
    decided("D3");
    await c.refresh();
    expect(rows()).toEqual([
      "OBJECTIVE  ✓ P1–P2 done · 2 decided",
      "OBJECTIVE  ✓ P3 done · 1 decided",
    ]);
    view.setToolsExpanded(true);
    const open = plain(view.render(80, 60, theme)).join("\n");
    for (const text of [done(1), "D2 · P1: Repair once more", done(3)])
      expect(open).toContain(text);
    view.dispose();
  });
});
