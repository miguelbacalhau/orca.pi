import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  arrival,
  arrive,
  ask,
  askedNow,
  handOn,
  posted,
  rewriting,
  sentWith,
  showQuestion,
  takeSent,
  withdraw,
} from "../../../src/core/answers/api.ts";

let asking: string | undefined;
beforeEach(() => {
  vi.useFakeTimers({ now: 1000 });
  asking = undefined;
  showQuestion(() => asking);
});
afterEach(() => {
  showQuestion(undefined);
  vi.useRealTimers();
});

/** `text` arrives from `source`, a moment after what came before. */
const arrives = (text: string, source = "interactive") => {
  vi.advanceTimersByTime(10);
  arrive(text, source);
  return Date.now();
};
/** The question `text` was sent with, and the user's words, when it had one. */
const questionBefore = (text: string, time: number) => {
  const { question, words } = arrival(text, time) ?? {};
  return question === undefined ? undefined : { question, words };
};
const q1 = (words: string) => ({ question: "q1", words });

describe("the question a message was sent with", () => {
  it("is the one noted as it was sent, whatever the chat shows when it arrives", () => {
    sentWith("go", "q1");
    asking = "q2";
    const at = arrives(" go\n");
    expect(questionBefore("go", at)).toEqual(q1("go"));
  });

  it("is none for what was typed with none, or that nobody noted", () => {
    asking = "q1";
    sentWith("go", undefined);
    expect(questionBefore("go", arrives("go"))).toBeUndefined();
    expect(questionBefore("go on", arrives("go on"))).toBeUndefined();
  });

  it("is what the chat shows as a client's prompt arrives over RPC", () => {
    asking = "q1";
    expect(questionBefore("go", arrives("go", "rpc"))).toEqual(q1("go"));
  });

  it("is none for what an extension sends as the user's, which takes nothing from what they sent", () => {
    asking = "q1";
    sentWith("build it", "q1");
    expect(
      questionBefore("build it", arrives("build it", "extension")),
    ).toBeUndefined();
    expect(takeSent("build it")).toBe("q1");
  });

  it("goes with each message once", () => {
    sentWith("go", "q1");
    const first = arrives("go");
    expect(questionBefore("go", first)).toEqual(q1("go"));
    // What arrives with those words after it was noted by nobody.
    const second = arrives("go");
    expect(questionBefore("go", second)).toBeUndefined();
    // A message that nothing arrived for has none, whatever arrived before.
    expect(questionBefore("go", second + 10)).toBeUndefined();
  });

  it("is only a message's whose text is those very words, never one they are merely in", () => {
    // Queued with the plan there, and taken back before Pi handed it on.
    sentWith("go", "q1");
    const at = arrives("go");
    // A template made this of a `/review` that was sent since.
    arrives("/review");
    expect(
      questionBefore("Check how to go about P1", at + 100),
    ).toBeUndefined();
    expect(questionBefore("go\n\n<file>x</file>", at + 100)).toBeUndefined();
    expect(questionBefore("let us go", at + 100)).toBeUndefined();
    // Still its own, should it come after all.
    expect(questionBefore("go", at + 100)).toEqual(q1("go"));
  });

  it("is a message's that core/mentions made of those words, and no other rewriting's", () => {
    sentWith("go, see @notes.txt", "q1");
    const at = arrives("go, see @notes.txt");
    const made = 'go, see @notes.txt\n\n<file name="notes.txt">';
    expect(questionBefore(made, at)).toBeUndefined();
    rewriting("go, see @notes.txt")(made);
    // The words as they were typed are no message any more.
    expect(questionBefore("go, see @notes.txt", at)).toBeUndefined();
    expect(questionBefore(made, at)).toEqual(q1("go, see @notes.txt"));
  });

  it("is none where what was rewritten and what was sent as that very text do not have the same question", () => {
    // Queued with the plan there, rewritten, and taken back into the input
    // as Pi then has it. Sent again as it is, with no plan before them.
    sentWith("go, see @notes.txt", "q1");
    arrives("go, see @notes.txt");
    const made = 'go, see @notes.txt\n\n<file name="notes.txt">';
    rewriting("go, see @notes.txt")(made);
    sentWith(made, undefined);
    const at = arrives(made);
    expect(questionBefore(made, at)).toBeUndefined();
    // Both are used up.
    expect(questionBefore(made, at)).toBeUndefined();
  });

  it("ties a rewriting to its own arrival, whatever arrives with the same words while it takes its time", () => {
    const made = 'go @notes.txt\n\n<file name="notes.txt">';
    // Steered in before the plan came,
    sentWith("go @notes.txt", undefined);
    const first = arrives("go @notes.txt");
    const one = rewriting("go @notes.txt");
    // and said again with it there, while the file of the first is read.
    sentWith("go @notes.txt ", "q1");
    arrives("go @notes.txt ");
    const other = rewriting("go @notes.txt ");
    one(made);
    // The first reaches the model before the second is rewritten.
    expect(questionBefore(made, first)).toBeUndefined();
    other(made);
    expect(questionBefore(made, Date.now())).toEqual(q1("go @notes.txt"));
  });

  it("ties each rewriting to its own words, when both arrived before either was handled", () => {
    sentWith("go @a.txt", "q1");
    sentWith("see @b.txt", undefined);
    arrives("go @a.txt");
    const at = arrives("see @b.txt");
    const first = rewriting("go @a.txt");
    const second = rewriting("see @b.txt");
    second("see @b.txt\n\n<file b>");
    first("go @a.txt\n\n<file a>");
    expect(questionBefore("go @a.txt\n\n<file a>", at)).toEqual(
      q1("go @a.txt"),
    );
    expect(questionBefore("see @b.txt\n\n<file b>", at)).toBeUndefined();
    // The same words twice at once: each rewriting has an arrival of its own.
    sentWith("go @a.txt", "q1");
    sentWith("go @a.txt", "q1");
    arrives("go @a.txt");
    const both = arrives("go @a.txt");
    for (const made of [rewriting("go @a.txt"), rewriting("go @a.txt")])
      made("go @a.txt\n\n<file a>");
    for (let n = 0; n < 2; n++)
      expect(questionBefore("go @a.txt\n\n<file a>", both)).toEqual(
        q1("go @a.txt"),
      );
    // And none without an arrival.
    rewriting("more @a.txt")("more");
    expect(questionBefore("more", both)).toBeUndefined();
  });

  it("is none for a message made before its words arrived", () => {
    sentWith("go", "q1");
    const at = arrives("go");
    expect(questionBefore("go", at - 1)).toBeUndefined();
    expect(questionBefore("go", at)).toBeDefined();
  });

  it("leaves every other message its own, in whatever order they are sent, taken and handed on", () => {
    // Queued before the plan came,
    sentWith("why two?", undefined);
    // then a command, which Pi runs at once and makes no message of,
    sentWith("/obj status", "q1");
    expect(takeSent("/obj status")).toBe("q1");
    // then their word for it.
    sentWith("go", "q1");
    const first = arrives("why two?");
    const second = arrives("go");
    // A steer overtakes what was queued before it.
    expect(questionBefore("go", second)).toEqual(q1("go"));
    expect(questionBefore("why two?", first)).toBeUndefined();
  });

  it("is none for each of the same words that were sent with it and without, and theirs again once they say it again", () => {
    // Sent before the plan appeared and queued, then again with it there:
    // Pi may hand on either first.
    sentWith("go", undefined);
    sentWith("go", "q1");
    arrives("go");
    const second = arrives("go");
    expect(questionBefore("go", second)).toBeUndefined();
    expect(questionBefore("go", second)).toBeUndefined();
    // Both are used up: the next one is its own.
    sentWith("go", "q1");
    expect(questionBefore("go", arrives("go"))).toEqual(q1("go"));

    // The same when only their arrival tells them apart,
    sentWith("go", undefined);
    arrives("go");
    asking = "q1";
    const both = arrives("go", "rpc");
    expect(questionBefore("go", both)).toBeUndefined();
    expect(questionBefore("go", both)).toBeUndefined();
    // and when one of them never became a message at all.
    arrives("go", "extension");
    expect(questionBefore("go", arrives("go", "rpc"))).toBeUndefined();
    expect(questionBefore("go", arrives("go", "rpc"))).toEqual(q1("go"));
  });

  it("is each one's when the same words were sent twice with the same question", () => {
    sentWith("go", "q1");
    sentWith("go", "q1");
    arrives("go");
    const second = arrives("go");
    expect(questionBefore("go", second)).toEqual(q1("go"));
    expect(questionBefore("go", second)).toEqual(q1("go"));
    expect(questionBefore("go", second)).toBeUndefined();
  });

  it("is none for a message without words", () => {
    asking = "q1";
    const at = arrives("  ", "rpc");
    expect(questionBefore("", at)).toBeUndefined();
    expect(questionBefore("  ", at)).toBeUndefined();
  });
});

describe("what a hub hands on for the user", () => {
  it("is the question of those words when they reach Pi, once, whatever else reaches it first", () => {
    handOn("build it", "q7");
    // A prompt of the hub's own, which is no message of the user's.
    expect(questionBefore("\0hub abc", arrives("\0hub abc", "rpc"))).toBe(
      undefined,
    );
    expect(questionBefore("build it", arrives("build it", "rpc"))).toEqual({
      question: "q7",
      words: "build it",
    });
    expect(
      questionBefore("build it", arrives("build it", "rpc")),
    ).toBeUndefined();
  });

  it("gives way to what the hub hands on next, were it nothing", () => {
    // Its words never came: the next ones say theirs first.
    handOn("go", "q7");
    handOn("go", undefined);
    expect(questionBefore("go", arrives("go", "rpc"))).toBeUndefined();
    handOn("go", "q7");
    handOn("why?", undefined);
    expect(questionBefore("go", arrives("go", "rpc"))).toBeUndefined();
  });

  it("goes with a command line, which arrives as no message", () => {
    handOn("/obj start", "q7");
    expect(takeSent("/obj open", askedNow)).toBeUndefined();
    expect(takeSent("/obj start", askedNow)).toBe("q7");
    expect(takeSent("/obj start", askedNow)).toBeUndefined();
  });
});

describe("a command line, which reaches Pi as no message", () => {
  it("is taken once with what it was sent with, and otherwise asks", () => {
    sentWith("/obj start", "q1");
    expect(takeSent("/obj start", () => "now")).toBe("q1");
    expect(takeSent("/obj start", () => "now")).toBe("now");
    expect(takeSent("/obj start")).toBeUndefined();
  });
});

describe("a session's start", () => {
  it("forgets what was sent, and what the chat showed", () => {
    asking = "q1";
    sentWith("go", "q1");
    handOn("on", "q1");
    const at = arrives("more", "rpc");
    showQuestion(undefined);
    expect(askedNow()).toBeUndefined();
    expect(takeSent("go")).toBeUndefined();
    expect(takeSent("on")).toBeUndefined();
    expect(questionBefore("more", at)).toBeUndefined();
  });
});

describe("what else waits in the chat", () => {
  it("is the question while it waits, and none once it is withdrawn", () => {
    ask("doctor");
    expect(askedNow()).toBe("doctor");
    withdraw("doctor");
    expect(askedNow()).toBeUndefined();
  });

  it("gives way to whichever was put in the chat last", () => {
    asking = "plan";
    posted("plan", 10);
    ask("doctor", 20);
    expect(askedNow()).toBe("doctor");
    // The plan is posted again, under the other.
    posted("plan", 30);
    expect(askedNow()).toBe("plan");
    ask("draft", 40);
    expect(askedNow()).toBe("draft");
    withdraw("draft");
    expect(askedNow()).toBe("plan");
    asking = undefined;
    expect(askedNow()).toBe("doctor");
  });

  it("is none when nobody knows which of two came last", () => {
    asking = "plan";
    ask("doctor", 0);
    expect(askedNow()).toBeUndefined();
    ask("draft", 5);
    ask("other", 5);
    expect(askedNow()).toBeUndefined();
  });

  it("is forgotten as a session begins, and not shown where the chat is another's", () => {
    ask("doctor");
    showQuestion(() => asking);
    expect(askedNow()).toBeUndefined();
    showQuestion(() => asking, false);
    ask("doctor");
    expect(askedNow()).toBeUndefined();
    asking = "plan";
    expect(askedNow()).toBe("plan");
    showQuestion(undefined);
    ask("doctor");
    expect(askedNow()).toBeUndefined();
  });

  it("goes with a client's prompt as it arrives over RPC", () => {
    ask("doctor");
    expect(
      questionBefore("install both", arrives("install both", "rpc")),
    ).toEqual({
      question: "doctor",
      words: "install both",
    });
  });
});
