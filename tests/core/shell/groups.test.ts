import { describe, expect, it } from "vitest";
import { ReplyCalls } from "../../../src/core/shell/api.ts";

describe("the shell calls of a conversation, by reply", () => {
  it("counts a reply's calls and its failures, and knows the last", () => {
    const replies = new ReplyCalls();
    expect(replies.of("a", true)).toBeUndefined();
    replies.call("a");
    replies.call("b");
    replies.fail("b");
    replies.fail("b");
    replies.fail("unknown");
    // Told of again, as a call heard before it was saved is.
    replies.call("a");
    expect(replies.of("a", true)).toEqual({
      count: 2,
      failed: 1,
      last: false,
      working: true,
      open: false,
    });
    expect(replies.of("b", false)).toMatchObject({
      last: true,
      working: false,
    });
  });

  it("gives the notes of a reply to its last call alone, and none where none was told", () => {
    const replies = new ReplyCalls();
    replies.call("a");
    replies.call("b");
    expect(replies.of("b", false)?.notes).toBeUndefined();
    replies.note("a", "A");
    replies.note("a", "A again");
    expect(replies.of("a", false)?.notes).toBeUndefined();
    expect(replies.of("b", false)?.notes).toEqual(["A again", undefined]);
    replies.remove("a");
    expect(replies.of("b", false)?.notes).toBeUndefined();
  });

  it("says the same by the same object, and anew after every change", () => {
    const replies = new ReplyCalls();
    replies.call("a");
    let last = replies.of("a", true);
    expect(replies.of("a", true)).toBe(last);
    for (const change of [
      () => replies.call("b"),
      () => replies.fail("b"),
      () => replies.note("a", "A"),
      () => replies.expand("b", true),
      () => replies.remove("b"),
    ]) {
      change();
      const now = replies.of("a", true);
      expect(now).not.toBe(last);
      expect(replies.of("a", true)).toBe(now);
      last = now;
    }
    expect(replies.of("a", false)).toMatchObject({ working: false });
  });

  it("begins another row after a message, and only the last reply works", () => {
    const replies = new ReplyCalls();
    replies.call("a");
    replies.part();
    expect(replies.of("a", true)).toMatchObject({ count: 1, working: false });
    replies.part();
    replies.call("b");
    expect(replies.of("a", true)).toMatchObject({ count: 1, last: true });
    expect(replies.of("b", true)).toMatchObject({ count: 1, working: true });
  });

  it("is open while any row of the reply is expanded, told before or after its call", () => {
    const replies = new ReplyCalls();
    replies.expand("b", true);
    replies.call("a");
    expect(replies.of("a", false)?.open).toBe(false);
    replies.call("b");
    expect(replies.of("a", false)?.open).toBe(true);
    replies.expand("a", true);
    replies.expand("a", true);
    replies.expand("b", false);
    expect(replies.of("b", false)?.open).toBe(true);
    replies.expand("a", false);
    expect(replies.of("b", false)?.open).toBe(false);
  });

  it("keeps the expanded rows of the calls that stay when it is read anew", () => {
    const replies = new ReplyCalls();
    replies.call("a");
    replies.call("b");
    replies.expand("a", true);
    replies.expand("b", true);
    replies.clear((id) => id === "a");
    expect(replies.has("a")).toBe(false);
    replies.call("a");
    replies.part();
    replies.call("b");
    expect(replies.of("a", false)?.open).toBe(true);
    expect(replies.of("b", false)?.open).toBe(false);
  });
});
