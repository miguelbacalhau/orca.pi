import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { questionBefore, showQuestion } from "../../../src/core/answers/api.ts";
import wireAnswers from "../../../src/core/answers/index.ts";

afterEach(() => showQuestion(undefined));

it("notes every input as it reaches Pi, and takes none from it", () => {
  const handlers: ((event: object) => unknown)[] = [];
  wireAnswers({
    on: (name: string, handler: (event: object) => unknown) => {
      expect(name).toBe("input");
      handlers.push(handler);
    },
  } as unknown as ExtensionAPI);
  showQuestion(() => "q1");
  const [input] = handlers;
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
