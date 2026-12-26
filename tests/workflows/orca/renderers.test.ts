import * as fs from "node:fs";
import * as path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Conversation,
  createConversationView,
} from "../../../src/core/conversation/api.ts";
import { objectiveRenderers } from "../../../src/workflows/orca/api.ts";
import type { ObjectiveSession } from "../../../src/workflows/orca/objective-host.ts";
import { plain, theme, told } from "../../core/conversation/fixture.ts";
import { type HostFixture, hostFixture } from "./host-fixture.ts";

/** The conversation of a real session, as a hub would have it on screen. */
describe("an objective's conversation", () => {
  const wait = { interval: 10 };
  let f: HostFixture;
  let hub: ReturnType<HostFixture["hub"]>;
  let key: string;
  beforeAll(async () => {
    initTheme("dark");
    f = await hostFixture();
    key = await f.objective("Two files", true);
    hub = f.hub();
  });
  afterAll(() => f.cleanup());

  const all: Conversation[] = [];
  /** A conversation told of whatever `session()` says. */
  const conversation = (session: () => ObjectiveSession) => {
    const c = new Conversation({ cwd: f.bare.main, onChange: () => {} });
    all.push(c);
    // A host has one listener.
    hub.host.listen((event) => {
      if (event.type === "record" && event.session === session())
        for (const c of all) c.read(event.record);
    });
    return c;
  };
  const screen = (c: Conversation) => {
    const view = createConversationView(c, {
      requestRender: () => {},
      renderers: objectiveRenderers(),
    });
    const rows = plain(view.render(100, 200, theme)).join("\n");
    view.dispose();
    return rows;
  };

  it("is the same whether it was followed, joined in the middle of a run, or read later", async () => {
    let session = hub.open(key);
    const followed = conversation(() => session);
    const joined = conversation(() => session);
    await session.ready;
    await followed.attach(session);
    const idle = (c: Conversation) =>
      vi.waitFor(() => expect(c.activity).toBeUndefined(), wait);

    const gate = path.join(f.agentDir, "gate");
    await session.fromUser(
      JSON.stringify([
        ["obj_context", { objective: key }],
        [
          "bash",
          {
            command: `printf 'first \\033[2Jline\\n'; until test -e '${gate}'; do sleep 0.05; done; echo second`,
          },
        ],
      ]),
    );
    await vi.waitFor(() => {
      expect(told(followed.items).join()).toContain("first line");
      expect(followed.activity).toEqual({ kind: "working", doing: "bash" });
    }, wait);
    await session.fromUser("And then this");
    await joined.attach(session);
    await vi.waitFor(
      () =>
        expect(followed.queue).toEqual({
          steering: ["And then this"],
          followUp: [],
        }),
      wait,
    );
    expect(screen(followed)).toContain("Steering: And then this");
    expect(joined.activity?.kind).toBe("working");
    // It was not there when that was queued: it knows the number.
    expect(joined.queue).toBeUndefined();
    expect(screen(joined)).toContain("1 queued");
    fs.writeFileSync(gate, "");
    await vi.waitFor(
      () => expect(told(followed.items).at(-1)).toBe("assistant: ok"),
      wait,
    );
    await idle(followed);
    await session.fromHub("Are you\ndone?");
    await vi.waitFor(
      () => expect(told(followed.items).slice(-2)[0]).toMatch(/^orca:hub/),
      wait,
    );
    await idle(followed);
    await idle(joined);

    const read = conversation(() => session);
    await read.attach(session);
    await followed.refresh();
    await joined.refresh();
    const rows = told(read.items);
    expect(rows.filter((row) => row.startsWith("bash: first"))).toHaveLength(1);
    expect(rows.filter((row) => row === "user: And then this")).toHaveLength(1);
    expect(rows).not.toContain("bash: interrupted");
    // Only who was there heard what no entry says.
    const saved = (c: Conversation) =>
      told(c.items).filter((row) => !/^(info|warning|error): /.test(row));
    expect(saved(followed)).toEqual(rows);
    expect(saved(joined)).toEqual(rows);

    const shown = screen(read);
    expect(shown).toMatch(/ HUB +Are you\n +done\?/);
    expect(shown).not.toContain("Message from the hub");
    // A call that only read left no row.
    expect(rows.join()).toContain("obj_context");
    expect(shown).not.toMatch(/OBJECTIVE +Context/);
    expect(shown).toContain("second");
    expect(read.facts).toMatchObject({
      model: "scripted",
      context: { window: 1000000, percent: expect.any(Number) },
      running: false,
    });
    // Which the footer says, not the chat.
    expect(shown).not.toContain("scripted");

    // Stopped, and opened again.
    const [first] = followed.items;
    await session.stop();
    followed.end("Stopped");
    session = hub.open(key);
    await session.ready;
    await followed.attach(session);
    expect(followed.items[0].id).toBe(first.id);
    await session.fromUser("Back again");
    await vi.waitFor(
      () => expect(told(followed.items)).toContain("user: Back again"),
      wait,
    );
    await idle(followed);
    await followed.refresh();
    await read.attach(session);
    expect(told(read.items).length).toBeGreaterThan(rows.length);
    expect(saved(followed)).toEqual(told(read.items));
    // The model is told all of it, the user a line.
    expect(told(read.items).join()).toContain("# Orca conversation");
    expect(screen(read)).not.toContain("# Orca conversation");
  });
});
