import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import {
  arrival,
  ask,
  onItsWay,
  sentWith,
  showQuestion,
  withdraw,
} from "../../../src/core/answers/api.ts";
import wireAnswers from "../../../src/core/answers/index.ts";

afterEach(() => showQuestion(undefined));

function wired() {
  const handlers: Record<string, (event: object) => unknown> = {};
  wireAnswers({
    on: (name: string, handler: (event: object) => unknown) => {
      handlers[name] = handler;
    },
  } as unknown as ExtensionAPI);
  expect(Object.keys(handlers)).toEqual([
    "input",
    "message_start",
    "agent_settled",
    "before_agent_start",
  ]);
  return handlers as {
    input: (event: object) => unknown;
    message_start: (event: object) => unknown;
    agent_settled: (event: object) => unknown;
    before_agent_start: (event: object) => unknown;
  };
}

it("tells the model of the questions that wait once, with its next message, and of none that was withdrawn", () => {
  const { before_agent_start: start } = wired();
  showQuestion(() => undefined);
  expect(start({})).toBeUndefined();
  ask("a", 1, "of a");
  ask("b", 2, "of b, first");
  // Replaced before the model ran: only what waits is told.
  ask("b", 3, "of b");
  ask("c", 4, "of c");
  withdraw("c");
  expect(start({})).toEqual({
    message: {
      customType: "answers:context",
      content: "of a\n\nof b",
      display: false,
    },
  });
  expect(start({})).toBeUndefined();
  // A session that begins tells nothing of the one before.
  ask("d", 5, "of d");
  showQuestion(() => undefined);
  expect(start({})).toBeUndefined();
});

it("notes every input as it reaches Pi, and takes none from it", () => {
  const handlers = wired();
  showQuestion(() => "q1");
  const input = handlers.input;
  expect(input({ type: "input", source: "rpc", text: "go" })).toBeUndefined();
  expect(arrival("go", Date.now())).toEqual({
    question: "q1",
    words: "go",
  });
  expect(
    input({ type: "input", source: "extension", text: "go" }),
  ).toBeUndefined();
  expect(arrival("go", Date.now())?.question).toBeUndefined();
});

it("knows a message of the user's to be on its way from their key press until it is in the conversation, or its run is over", () => {
  const handlers = wired();
  const input = (text: string, source = "interactive") =>
    handlers.input({ type: "input", source, text });
  const user = { message: { role: "user" } };
  expect(onItsWay()).toBe(false);
  sentWith("go", undefined);
  expect(onItsWay()).toBe(true);
  handlers.message_start({ message: { role: "assistant" } });
  expect(onItsWay()).toBe(true);
  handlers.message_start(user);
  expect(onItsWay()).toBe(false);
  // No run comes of these, and none of what an extension sends is the user's.
  sentWith("/obj build", undefined);
  sentWith("!ls", undefined);
  input("told", "extension");
  // The hub's own requests come as a client's prompts do.
  input("\0orca.pi/hub {}", "rpc");
  expect(onItsWay()).toBe(false);
  // A skill or a template is a command until it reaches the model.
  input("/skill:audit");
  expect(onItsWay()).toBe(true);
  handlers.agent_settled({});
  expect(onItsWay()).toBe(false);
  // Something took it and told nobody.
  vi.useFakeTimers();
  try {
    input("go");
    vi.advanceTimersByTime(59_000);
    expect(onItsWay()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(onItsWay()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
