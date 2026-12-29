import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  arrive,
  rewriting,
  sentWith,
  showQuestion,
} from "../../../src/core/answers/api.ts";
import { DISCUSS_NOTE } from "../../../src/core/modal/api.ts";
import {
  fromUser,
  userAsked,
  userBehind,
  userMark,
  userMessage,
  userOrder,
  userSaw,
} from "../../../src/session/origin/api.ts";
import wireOrigin from "../../../src/session/origin/index.ts";
import { type PiOptions, type PiSession, startPi } from "../fixture.ts";

let root: string;
let cwd: string;
let pi: PiSession;
/** Whether the user was behind each `probe` call the model made. */
let seen: boolean[];
/** The question each such call found the user's message sent with. */
let saw: (string | undefined)[];
/** The words each such call found that may order something. */
let ordered: (string | undefined)[];
/** The question the chat shows. */
let asking: string | undefined;
/** What `probe` does before it looks. */
let during: (() => unknown) | undefined;
let terminate: boolean;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "origin-")));
  cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  seen = [];
  saw = [];
  ordered = [];
  asking = undefined;
  showQuestion(() => asking);
  during = undefined;
  terminate = false;
});
afterEach(async () => {
  showQuestion(undefined);
  await pi.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

async function start(options: Partial<PiOptions> = {}) {
  pi = await startPi({
    cwd,
    wire: (api) => {
      // As `core/answers` does, whose wiring its own tests cover.
      api.on("input", ({ source, text }) => {
        arrive(text, source);
      });
      wireOrigin(api);
      api.registerTool({
        name: "probe",
        label: "probe",
        description: "probe",
        parameters: Type.Object({}),
        execute: async () => {
          await during?.();
          seen.push(userBehind());
          saw.push(userSaw()?.question);
          ordered.push(userOrder());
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
/** A command of theirs, run now. */
const ran = (words: string) => ({ asked: Date.now(), words });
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

  it("gives the user's own words, and none of a message that only discusses or is not theirs", async () => {
    await start();
    const says = async (text: string) => {
      pi.script(probe(), done());
      await pi.session.prompt(text);
    };
    await says("plan it and build it");
    await says(`build it\n\n${DISCUSS_NOTE}`);
    pi.script(probe(), done(), probe(), done());
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    pi.api.sendMessage(fromUser(theirs(), ran("/obj start a flag")), {
      triggerTurn: true,
    });
    await settled();
    expect(seen).toEqual([true, true, false, true]);
    expect(ordered).toEqual([
      "plan it and build it",
      undefined,
      undefined,
      "/obj start a flag",
    ]);
  });

  it("counts a message a command sends for the user, at once or queued", async () => {
    await start();
    const send = () =>
      pi.api.sendMessage(fromUser(theirs(), ran("/do it")), {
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
      pi.api.sendMessage(
        fromUser(theirs(), { ...ran("/do it"), asked: 1000 }),
        {
          triggerTurn: true,
          deliverAs: "followUp",
        },
      );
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

  it("tells their messages apart, and what each was marked with as it reached Pi", async () => {
    await start();
    let mark = 7;
    const at = (n: number) => new Map([["key", n]]);
    showQuestion(undefined, true, () => at(mark));
    const read: [string | undefined, number | undefined][] = [];
    during = async () => {
      read.push([userMessage(), userMark()?.get("key")]);
      if (read.length !== 1) return;
      await pi.session.prompt("go", {
        source: "interactive",
        streamingBehavior: "followUp",
      });
      // What comes to pass before the model gets it is after it was sent.
      mark = 9;
      pi.api.sendMessage(
        fromUser(theirs(), { ...ran("/do it"), mark: at(8) }),
        {
          triggerTurn: true,
          deliverAs: "followUp",
        },
      );
    };
    pi.script(probe(), probe(), done(), probe(), done(), probe(), done());
    await pi.say("go");
    await settled();
    expect(read.map(([, at]) => at)).toEqual([7, 7, 7, 8]);
    const [first, again, second, command] = read.map(([id]) => id);
    expect(again).toBe(first);
    expect(new Set([first, second, command]).size).toBe(3);
    expect(userMessage()).toBeUndefined();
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

  it("tells which question was before them as they sent what the model answers", async () => {
    await start();
    pi.script(probe(), done(), probe(), done(), probe(), done());
    // Typed with none before them, whatever the chat shows since.
    sentWith("go", undefined);
    asking = "q1";
    await pi.say("go");
    // Typed with it before them.
    sentWith("go", "q1");
    await pi.say("go");
    expect(userSaw()).toBeUndefined();
    // A client's prompt, as it arrives.
    await pi.session.prompt("build it", { source: "rpc" });
    expect(saw).toEqual([undefined, "q1", "q1"]);
  });

  it("goes by the message that was sent, however long it waited, and by the last of theirs", async () => {
    await start();
    during = async () => {
      // Queued before the question came, and answered after it did.
      if (saw.length === 0) {
        sentWith("go", undefined);
        await pi.session.followUp("go");
        asking = "q1";
      }
      // With it before them, into the run of the one before.
      if (saw.length === 1) {
        sentWith("yes, build it", "q1");
        await pi.session.steer("yes, build it");
      }
      // Another, with another question before them by then.
      if (saw.length === 2) {
        asking = "q2";
        sentWith("and P3?", "q2");
        await pi.session.steer("and P3?");
      }
    };
    pi.script(probe(), done(), probe(), probe(), probe(), done());
    await pi.say("plan it");
    await settled();
    expect(userSaw()).toBeUndefined();
    expect(saw).toEqual([undefined, undefined, "q1", "q2"]);
  });

  it("tells it for what they queued behind a run with the question before them", async () => {
    await start();
    asking = "q1";
    during = async () => {
      if (saw.length > 0) return;
      sentWith("go", "q1");
      await pi.session.followUp("go");
      // Whatever the chat shows by the time it is their turn.
      asking = undefined;
    };
    pi.script(probe(), done(), probe(), done());
    await pi.say("what is in P2?");
    await settled();
    expect(saw).toEqual([undefined, "q1"]);
  });

  it("tells none for a run the user did not begin, or that a command began for them", async () => {
    await start();
    asking = "q1";
    pi.script(probe(), done(), probe(), done(), probe(), done());
    sentWith("go", "q1");
    await pi.say("go");
    // A result that comes by itself, after what they sent with it before them.
    pi.api.sendMessage(theirs(), { triggerTurn: true });
    await settled();
    pi.api.sendMessage(fromUser(theirs(), ran("/do it")), {
      triggerTurn: true,
    });
    await settled();
    expect(seen).toEqual([true, false, true]);
    expect(saw).toEqual(["q1", undefined, undefined]);
  });

  it("tells the user's own words, without what core/mentions put under them, and none for what another made of them", async () => {
    await start();
    asking = "q1";
    const told: (ReturnType<typeof userSaw> | undefined)[] = [];
    during = () => {
      told.push(userSaw());
    };
    let known = true;
    pi.api.on("input", ({ text }) => {
      const made = `${text}\n\n<file>secret</file>`;
      if (known) rewriting(text)(made);
      return { action: "transform", text: made };
    });
    pi.script(probe(), done(), probe(), done());
    sentWith("go, see @notes", "q1");
    await pi.say("go, see @notes");
    // A rewriting that is not ours: nobody knows what it left of their words.
    known = false;
    sentWith("go, see @notes", "q1");
    await pi.say("go, see @notes");
    expect(told).toEqual([
      { question: "q1", words: "go, see @notes" },
      undefined,
    ]);
  });

  it("tells it for a message with an image", async () => {
    await start();
    asking = "q1";
    pi.script(probe(), done());
    sentWith("go", "q1");
    await pi.session.prompt("go", {
      images: [
        {
          type: "image",
          mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        },
      ],
    });
    expect(saw).toEqual(["q1"]);
  });
});
