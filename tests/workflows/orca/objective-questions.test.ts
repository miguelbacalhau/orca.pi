import { describe, expect, it, vi } from "vitest";
import {
  answerLine,
  type ChatQuestion,
  ChatQuestions,
  choiceLine,
  choiceList,
  postQuestion,
  readAnswer,
} from "../../../src/workflows/orca/objective-questions.ts";

const plan: ChatQuestion = {
  id: "q1",
  title: "Build plan 1?",
  options: ["build it", "just save it"],
};

describe("readAnswer", () => {
  it.each([
    ["1", 1],
    [" 2 \n", 2],
    ["1.", 1],
    ["2)", 2],
    ["2 for now", 2],
    ["1\nand hurry", 1],
  ])("takes %j as option %i, with every word", (text, option) => {
    expect(readAnswer(text, plan.options)).toEqual({
      option,
      words: text.trim(),
    });
  });
  it.each([
    "",
    "0",
    "3",
    "12",
    "01",
    "-1",
    "1.5 days",
    "1st, rename it",
    "1. Rename it\n2. Split P2",
    "2, but later",
    "build it: 1",
    "/obj start",
  ])("takes %j as a message", (text) => {
    expect(readAnswer(text, plan.options)).toBeUndefined();
  });
});

describe("a question in the chat", () => {
  it("ends its document, collapsed and whole, with the numbered options", () => {
    const appendEntry = vi.fn();
    postQuestion(
      { appendEntry },
      plan,
      { title: "Plan", summary: "Short\n", details: "Whole\n\n" },
      choiceLine(plan, "write what to change"),
    );
    const options =
      "**Build plan 1?** Write `1` build it, `2` just save it, or write what to change.\n";
    expect(appendEntry).toHaveBeenCalledExactlyOnceWith("orca:document", {
      title: "Plan",
      summary: `Short\n\n${options}`,
      details: `Whole\n\n${options}`,
      source: "objective",
      question: "q1",
    });
  });

  it("says what was recorded, with the words beside the number", () => {
    expect(answerLine(plan, { option: 1, words: "1" })).toBe(
      "Your answer to “Build plan 1?”: 1 build it",
    );
    expect(answerLine(plan, { option: 2, words: "2 for now" })).toBe(
      "Your answer to “Build plan 1?”: 2 just save it\n2 for now",
    );
  });

  it("takes one answer, for the question the user had before them", () => {
    const changed = vi.fn();
    const questions = new ChatQuestions(changed);
    const take = vi.fn(() => {
      // It waits no more by the time anything comes of it.
      expect(questions.of("a")).toBeUndefined();
    });
    expect(questions.answer("a", "1", "q1")).toBe(false);
    questions.ask("a", plan, take);
    expect(questions.of("a")).toBe(plan);
    // Of another objective, of a question before it, or no option.
    expect(questions.answer("b", "1", "q1")).toBe(false);
    expect(questions.answer("a", "1", "q0")).toBe(false);
    expect(questions.answer("a", "3", "q1")).toBe(false);
    expect(take).not.toHaveBeenCalled();
    expect(questions.answer("a", "1", "q1")).toBe(true);
    expect(questions.answer("a", "2", "q1")).toBe(false);
    expect(take).toHaveBeenCalledExactlyOnceWith({ option: 1, words: "1" });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("takes none once it is withdrawn", () => {
    const changed = vi.fn();
    const questions = new ChatQuestions(changed);
    const take = vi.fn();
    questions.ask("a", plan, take);
    questions.withdraw("a");
    questions.withdraw("a");
    expect(questions.answer("a", "1", "q1")).toBe(false);
    expect(take).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("lists a build's options, or asks for the user's own words", () => {
    expect(choiceList({ ...plan, options: ["go on", "stop"] })).toMatch(
      /^1\. go on\n2\. stop\n\nWrite the number, and after it the reason/,
    );
    expect(choiceList({ ...plan, options: [] })).toMatch(
      /^Answer in your own words/,
    );
  });
  it("waits on after an answer that lacks something, and ends with its signal", async () => {
    const questions = new ChatQuestions(() => {});
    const abort = new AbortController();
    const wait = () =>
      questions.wait(
        "a",
        plan,
        abort.signal,
        ({ option, words }) => option === 2 && words === "2",
      );
    const answered = wait();
    expect(questions.answer("a", "2", "q1")).toBe(true);
    expect(questions.of("a")).toEqual(plan);
    expect(questions.answer("a", "2 it is late", "q1")).toBe(true);
    expect(questions.answer("a", "1", "q1")).toBe(false);
    expect(await answered).toEqual({ option: 2, words: "2 it is late" });

    const stopped = wait();
    abort.abort(new Error("Stopped"));
    await expect(stopped).rejects.toThrow("Stopped");
    expect(questions.of("a")).toBeUndefined();
    await expect(wait()).rejects.toThrow("Stopped");
    expect(questions.of("a")).toBeUndefined();
  });
  it("takes words passed on only for a question without options, written after it was asked", async () => {
    const questions = new ChatQuestions(() => {});
    const { signal } = new AbortController();
    const reading = { reading: "Spaces" };
    void questions.wait("a", plan, signal);
    expect(() => questions.pass("a", "q1", reading)).toThrow(
      "only the user answers this one",
    );
    expect(questions.of("a")).toEqual(plan);
    const open = { id: "q2", title: "Which case?", options: [] };
    const answered = questions.wait("a", open, signal);
    // A number says nothing here: it goes to the model like any message.
    expect(questions.answer("a", "1", "q2")).toBe(false);
    expect(() => questions.pass("a", "q1", reading)).toThrow(
      "does not wait any more",
    );
    questions.hear("b", "Tabs");
    questions.hear("a", " ");
    expect(() => questions.pass("a", "q2", reading)).toThrow(
      "wrote nothing here since this was asked",
    );
    questions.hear("a", "which is usual?");
    questions.hear("a", " the second one\n");
    questions.pass("a", "q2", reading);
    expect(await answered).toEqual({
      words: "which is usual?\n\nthe second one",
      ...reading,
    });
    expect(() => questions.pass("a", "q2", reading)).toThrow(
      "does not wait any more",
    );
    // What says no more than their words is no reading of them.
    const plain = questions.wait("a", open, signal);
    // And what was said to the last one went with it.
    questions.hear("a", "Lower");
    questions.pass("a", "q2", { reading: "Lower" });
    expect(await plain).toEqual({ words: "Lower" });
  });
});
