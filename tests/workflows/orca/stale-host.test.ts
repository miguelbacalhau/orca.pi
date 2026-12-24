import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onNotice } from "../../../src/core/notice/api.ts";
import {
  runningVersion,
  versionLabel,
} from "../../../src/session/version/api.ts";
import { staleHostNotice } from "../../../src/workflows/orca/hub.ts";
import wireOrca from "../../../src/workflows/orca/index.ts";
import {
  ObjectiveHost,
  objectiveHost,
  staleHost,
} from "../../../src/workflows/orca/objective-host.ts";

import { type PiSession, startPi } from "../../session/fixture.ts";
import { fixture } from "./fixture.ts";

const KEY = Symbol.for("orca.pi/objective-host");
const holder = globalThis as Record<symbol, unknown>;
const is = (orca: string) => Promise.resolve(orca);

afterEach(() => {
  delete holder[KEY];
});

/**
 * The host as a `/reload` leaves it after an update: the object of the load
 * before, whose class this load's code is not.
 */
describe("a host that outlived an update", () => {
  it("is this load's own until a reload, and then of whichever Orca made it", async () => {
    // No session has read which Orca runs here: this load says so then.
    const host = objectiveHost();
    expect(host).toBeInstanceOf(ObjectiveHost);
    expect(host.orca).toBeUndefined();
    expect(await staleHost(is("1a2b3c4"))).toBeUndefined();
    expect(await host.orca).toBe("1a2b3c4");
    // Said once: what is loaded later does not make it another's.
    expect(await staleHost(is("5d6e7f8"))).toBeUndefined();
    expect(await host.orca).toBe("1a2b3c4");
    expect(objectiveHost()).toBe(host);

    // The same object under a load whose class is another: a reload.
    const reloaded = (orca: unknown, sessions: unknown[] = []) => {
      holder[KEY] = { orca, all: () => sessions };
    };
    reloaded(is("1a2b3c4"));
    // Nothing was updated: the code is the same.
    expect(await staleHost(is("1a2b3c4"))).toBeUndefined();
    expect(await staleHost(is("5d6e7f8"))).toEqual({
      orca: "1a2b3c4",
      sessions: 0,
    });
    // Its sessions go on, and are counted while they run.
    reloaded(is("1a2b3c4"), [{ over: false }, { over: true }, {}]);
    expect(await staleHost(is("1a2b3c4+"))).toEqual({
      orca: "1a2b3c4",
      sessions: 2,
    });
    // It is left where it is: nothing takes its place.
    const old = holder[KEY];
    await staleHost(is("5d6e7f8"));
    expect(holder[KEY]).toBe(old);
  });

  it("is told of also when it cannot say which Orca made it, or what it hosts", async () => {
    // One from before hosts said so.
    holder[KEY] = { all: () => [{ over: false }] };
    expect(await staleHost(is("5d6e7f8"))).toEqual({
      orca: undefined,
      sessions: 1,
    });
    // What it hosts is unknown then, which is not nothing.
    holder[KEY] = {
      orca: Promise.reject(new Error("git")),
      all: () => {
        throw new Error("another shape");
      },
    };
    expect(await staleHost(is("5d6e7f8"))).toEqual({
      orca: undefined,
      sessions: undefined,
    });
    holder[KEY] = { orca: 7 };
    expect(await staleHost(is("5d6e7f8"))).toEqual({
      orca: undefined,
      sessions: undefined,
    });
    holder[KEY] = { orca: is("1a2b3c4"), all: () => "many" };
    expect(await staleHost(is("5d6e7f8"))).toEqual({
      orca: "1a2b3c4",
      sessions: undefined,
    });
  });

  it("is told of as a terminal session starts, before that uses it, and goes on hosting", async () => {
    const f = await fixture();
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(f.bare.root, "agent"));
    // The load before made it: its own class, as far as this one can tell.
    const made = new ObjectiveHost();
    made.orca = is("0ld0ld0");
    // The user has read it by the time the session first uses the host.
    const order: string[] = [];
    vi.spyOn(made, "forget").mockImplementation(() => {
      order.push("host");
    });
    onNotice(() => order.push("notice"));
    holder[KEY] = new Proxy(made, { getPrototypeOf: () => Object.prototype });
    expect(objectiveHost()).not.toBeInstanceOf(ObjectiveHost);
    const notices = (pi: PiSession) =>
      pi.session.sessionManager
        .getEntries()
        .flatMap((e) =>
          e.type === "custom" && e.customType === "orca:notice"
            ? [e.data as { level: string; text: string }]
            : [],
        );
    const start = (mode: "tui" | "rpc") =>
      startPi({
        cwd: f.bare.main,
        mode,
        wire: (api) => {
          wireOrca(api);
        },
      });
    let pi = await start("tui");
    try {
      const running = versionLabel(await runningVersion(pi.api));
      expect(notices(pi)).toEqual([
        {
          level: "warning",
          text: staleHostNotice({ orca: "0ld0ld0", sessions: 0 }, running),
        },
      ]);
      expect(pi.errors).toEqual([]);
      // The session started on it all the same, and nothing took its place.
      expect(order).toEqual(["notice", "host"]);
      expect(Object.is(objectiveHost(), holder[KEY])).toBe(true);
      await pi.dispose();
      // A session that hosts nothing has nothing to say of it.
      pi = await start("rpc");
      expect(notices(pi)).toEqual([]);
    } finally {
      await pi.dispose();
      onNotice(undefined);
      vi.unstubAllEnvs();
      f.bare.cleanup();
    }
  });

  it("says which code hosts the sessions, what to do, and what that ends", () => {
    expect(staleHostNotice({ orca: "1a2b3c4", sessions: 2 }, "5d6e7f8")).toBe(
      [
        "This Pi still hosts objective sessions with the code of Orca 1a2b3c4, not of 5d6e7f8, which the rest of it runs since the last /reload.",
        "A reload does not replace what launches and follows the sessions. Quit Pi and start it again to host them with the code that is installed.",
        "2 sessions run and end with it: what a build has done is kept, and /obj start goes on with it.",
      ].join("\n"),
    );
    const one = staleHostNotice({ orca: undefined, sessions: 1 }, "5d6e7f8");
    expect(one).toContain("the code of an Orca from before this update, not");
    expect(one).toContain("1 session runs and ends with it:");
    expect(
      staleHostNotice({ orca: "1a2b3c4", sessions: 0 }, "5d6e7f8"),
    ).toMatch(/\nNo session runs now\.$/);
    // It does not say that none runs when it cannot know.
    expect(
      staleHostNotice({ orca: "1a2b3c4", sessions: undefined }, "5d6e7f8"),
    ).toMatch(/\nSessions may run, and end with it: what a build has done/);
  });
});
