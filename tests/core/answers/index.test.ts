import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import {
  ask,
  questionBefore,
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
  expect(Object.keys(handlers)).toEqual(["input", "before_agent_start"]);
  return handlers as {
    input: (event: object) => unknown;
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
  expect(questionBefore("go", Date.now())).toEqual({
    question: "q1",
    words: "go",
  });
  expect(
    input({ type: "input", source: "extension", text: "go" }),
  ).toBeUndefined();
  expect(questionBefore("go", Date.now())).toBeUndefined();
});
