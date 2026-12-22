import { describe, expect, it } from "vitest";
import {
  QUESTION_STATUS,
  QUESTION_VERSION,
  QuestionReader,
} from "../../../src/core/questions/api.ts";

const type = "extension_ui_request";
const status = (record?: object | string) => ({
  type,
  id: "s",
  method: "setStatus",
  statusKey: QUESTION_STATUS,
  ...(record === undefined
    ? {}
    : {
        statusText:
          typeof record === "string" ? record : JSON.stringify(record),
      }),
});
const asked = (id: string, v: number = QUESTION_VERSION) =>
  status({ v, type: "asked", id, kind: "pick", title: id });
const select = (id: string) => ({
  type,
  id,
  method: "select",
  title: "t",
  options: ["a"],
});
const read = (...records: unknown[]) => {
  const reader = new QuestionReader();
  return records.flatMap((record) => reader.read(record) ?? []);
};

describe("QuestionReader", () => {
  it("pairs a question with the request right after it, and passes a withdrawal on by its id", () => {
    expect(
      read(
        asked("q1"),
        select("r1"),
        status(),
        asked("q2"),
        { type, id: "r2", method: "input", title: "t" },
        status(),
        { type: "agent_end" },
        status({ v: 1, type: "withdrawn", id: "q1", reason: "aborted" }),
        status(),
      ),
    ).toEqual([
      {
        type: "asked",
        request: "r1",
        method: "select",
        question: { id: "q1", kind: "pick", title: "q1" },
      },
      {
        type: "asked",
        request: "r2",
        method: "input",
        question: { id: "q2", kind: "pick", title: "q2" },
      },
      { type: "withdrawn", id: "q1", reason: "aborted" },
    ]);
  });

  it("leaves a dialog bare that is another extension's, another version's, or not adjacent", () => {
    const bare = { type: "asked", request: "r", method: "select" };
    expect(read(select("r"))).toEqual([bare]);
    expect(read({ ...select("r"), method: "editor" })).toEqual([
      { ...bare, method: "editor" },
    ]);
    expect(read(asked("q", 2), select("r"))).toEqual([bare]);
    expect(read(status("not JSON"), select("r"))).toEqual([bare]);
    expect(read(status("null"), select("r"))).toEqual([bare]);
    expect(read(asked("q"), { type: "agent_end" }, select("r"))).toEqual([
      bare,
    ]);
  });
});
