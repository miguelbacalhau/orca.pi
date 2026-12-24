import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fromUser,
  userAsked,
  userBehind,
} from "../../../src/session/origin/api.ts";
import wireOrigin from "../../../src/session/origin/index.ts";
import { type PiOptions, type PiSession, startPi } from "../fixture.ts";

let root: string;
let cwd: string;
let pi: PiSession;
/** Whether the user was behind each `probe` call the model made. */
let seen: boolean[];
/** What `probe` does before it looks. */
let during: (() => unknown) | undefined;
let terminate: boolean;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "origin-")));
  cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  seen = [];
  during = undefined;
  terminate = false;
});
afterEach(async () => {
  await pi.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(options: Partial<PiOptions> = {}) {
  pi = await startPi({
    cwd,
    wire: (api) => {
      wireOrigin(api);
      api.registerTool({
        name: "probe",
        label: "probe",
        description: "probe",
        parameters: Type.Object({}),
        execute: async () => {
          await during?.();
          seen.push(userBehind());
          return { content: [], details: {}, terminate };
        },
      });
    },
    ...options,
  });
}
const probe = () => fauxAssistantMessage([fauxToolCall("probe", {})]);
const done = () => fauxAssistantMessage("done");
const failure = (errorMessage: string) =>
  fauxAssistantMessage("", { stopReason: "error", errorMessage });
const theirs = (text = "a report") => ({
  customType: "other",
  content: text,
  display: false,
  details: { text },
});
const settled = () => pi.session.waitForIdle();
/** An extension's report, queued to follow the work in progress. */
const report = () =>
  pi.api.sendMessage(theirs(), { triggerTurn: true, deliverAs: "followUp" });
/** For `during`: `act`, on the first call only. */
const once = (act: () => unknown) => () => {
  during = undefined;
  return act();
};
type Delivery = Parameters<ExtensionAPI["sendMessage"]>[1];

describe("whether the user is behind the run", () => {
  it("counts a typed prompt and one over RPC until the run ends", async () => {
    await start();
    expect(userBehind()).toBe(false);
    pi.script(probe(), probe(), done());
    await pi.say("build it");
    expect(userBehind()).toBe(false);
    pi.script(probe(), done());
    await pi.session.prompt("build it", { source: "rpc" });
    expect(seen).toEqual([true, true, true]);
  });

  it("counts a run by the kind of message that starts it, not by who sent it", async () => {
    await start();
    pi.script(probe(), done(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    pi.api.sendUserMessage("build it");
    await expect.poll(() => seen).toEqual([false, true]);
    await settled();
  });

  it("counts the user's steering and following up into such a run", async () => {
    await start();
    during = () => {
      if (seen.length === 0) return pi.session.steer("build it");
      if (seen.length === 2) return pi.session.followUp("and again");
    };
    pi.script(probe(), probe(), probe(), done(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    // The third call still works on the steering message.
    expect(seen).toEqual([false, true, true, true]);
  });

  it("stops counting when a queued message follows the user's answered one", async () => {
    await start();
    during = once(report);
    pi.script(probe(), probe(), done(), probe(), done());
    await pi.say("what is there?");
    expect(seen).toEqual([true, true, false]);
  });

  it("stops counting once every call of a reply ended the run", async () => {
    await start();
    terminate = true;
    during = once(report);
    pi.script(probe(), probe());
    await pi.say("look");
    expect(seen).toEqual([true, false]);
  });

  it.each<Delivery>([
    { deliverAs: "nextTurn" },
    { triggerTurn: false },
    { triggerTurn: true },
  ])(
    "lets a message ride along with an unanswered prompt: %j",
    async (delivery) => {
      await start({
        before: (api) =>
          api.on("before_agent_start", () => ({ message: theirs() })),
      });
      if (delivery?.deliverAs) pi.api.sendMessage(theirs(), delivery);
      else during = () => pi.api.sendMessage(theirs(), delivery);
      pi.script(probe(), probe(), done(), done());
      await pi.say("build it");
      expect(seen).toEqual([true, true]);
    },
  );

  it("counts a queued prompt, whatever is steered in before it", async () => {
    await start();
    during = once(async () => {
      await pi.session.followUp("build it");
      pi.api.sendMessage(theirs(), { triggerTurn: true });
    });
    pi.script(probe(), probe(), done(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([false, false, true]);
  });

  it("counts a queued prompt delivered together with a report after a failed reply", async () => {
    await start({
      settings: { followUpMode: "all", retry: { enabled: false } },
    });
    during = once(async () => {
      await pi.session.followUp("build it");
      report();
    });
    pi.script(probe(), failure("broken"), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([false, true]);
  });

  it("counts a message a command sends for the user, at once or queued", async () => {
    await start();
    const send = () =>
      pi.api.sendMessage(fromUser(theirs()), {
        triggerTurn: true,
        deliverAs: "followUp",
      });
    pi.script(probe(), done());
    send();
    await settled();
    during = once(send);
    pi.script(probe(), done(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([true, false, true]);
  });

  it("keeps the origin through a retry, whatever arrives before it", async () => {
    await start({
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
    });
    const failing = () => {
      pi.api.sendMessage(theirs(), { triggerTurn: true });
      return failure("overloaded");
    };
    pi.script(probe(), failing, probe(), done());
    await pi.say("build it");
    expect(seen).toEqual([true, true]);
    pi.script(failing, probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([true, true, false]);
  });

  it("does not take a truncated reply for an answer", async () => {
    await start();
    pi.script(
      () => {
        report();
        return fauxAssistantMessage("I will", { stopReason: "length" });
      },
      probe(),
      done(),
    );
    await pi.say("build it");
    expect(seen).toEqual([true]);
  });

  it("tells when they asked, however long that waited for its turn", async () => {
    await start();
    const asked: number[] = [];
    let queued = 0;
    during = async () => {
      asked.push(userAsked());
      if (asked.length > 1) return;
      pi.api.sendMessage(fromUser(theirs(), 1000), {
        triggerTurn: true,
        deliverAs: "followUp",
      });
      await pi.session.followUp("and again");
      queued = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    pi.script(probe(), done(), probe(), done(), probe(), done());
    const before = Date.now();
    await pi.say("build it");
    expect(asked[0]).toBeGreaterThanOrEqual(before);
    expect(asked[1]).toBe(1000);
    expect(asked[2]).toBeLessThanOrEqual(queued);
    expect(userAsked()).toBe(0);
  });

  it("judges the run after an abort by what starts it", async () => {
    await start();
    const aborted = async () => {
      during = once(() => {
        void pi.session.abort();
      });
      pi.script(probe(), done());
      await pi.say("build it");
      await settled();
      expect(userBehind()).toBe(false);
      seen = [];
    };
    await aborted();
    pi.script(probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([false]);
    await aborted();
    pi.script(probe(), done());
    await pi.say("build it");
    expect(seen).toEqual([true]);
  });

  it("keeps the origin through a compaction, whatever is added after it", async () => {
    await start({
      settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
      after: (api) =>
        api.on("session_compact", () => {
          api.sendMessage(theirs("context again"));
        }),
    });
    const compacted = () =>
      pi.session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "compaction").length;
    const overflow = () => failure("prompt is too long: 300000 tokens");
    const summary = () => fauxAssistantMessage("a summary");
    pi.script(done());
    await pi.say("hello");
    pi.script(probe(), overflow(), summary(), summary(), probe(), done());
    await pi.say("build it");
    expect(compacted()).toBe(1);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).not.toContain(false);
    seen.length = 0;
    pi.script(probe(), overflow(), summary(), summary(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(compacted()).toBe(2);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).not.toContain(true);
  });

  it("starts a new session with nobody behind it", async () => {
    await start();
    during = async () => {
      seen.push(userBehind());
      await pi.session.reload();
    };
    pi.script(probe(), done());
    await pi.say("build it");
    expect(seen[0]).toBe(true);
    expect(userBehind()).toBe(false);
    seen = [];
    during = undefined;
    pi.script(probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    expect(seen).toEqual([false]);
  });
});
