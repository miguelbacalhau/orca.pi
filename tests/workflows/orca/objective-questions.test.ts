import { describe, expect, it, vi } from "vitest";
import {
  asQuestion,
  type ChatQuestion,
  ChatQuestions,
} from "../../../src/workflows/orca/objective-questions.ts";

const plan: ChatQuestion = { id: "q1", title: "Build plan 1?" };

describe("a question in the chat", () => {
  it("ends its document, collapsed and whole, with what it asks", () => {
    expect(
      asQuestion(
        plan,
        { title: "Plan", summary: "Short\n", details: "Whole\n\n" },
        "Build it, or tell me what to change.",
      ),
    ).toEqual({
      title: "Plan",
      summary: "Short\n\nBuild it, or tell me what to change.\n",
      details: "Whole\n\nBuild it, or tell me what to change.\n",
      source: "objective",
      question: "q1",
    });
  });

  it("waits, one of each objective, until it is withdrawn", () => {
    const changed = vi.fn();
    const questions = new ChatQuestions(changed);
    questions.ask("a", plan);
    expect(questions.of("a")).toBe(plan);
    expect(questions.of("b")).toBeUndefined();
    const next = { id: "q2", title: "Build plan 2?" };
    questions.ask("a", next);
    expect(questions.of("a")).toBe(next);
    questions.withdraw("a");
    questions.withdraw("a");
    expect(questions.of("a")).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);
  });
});
