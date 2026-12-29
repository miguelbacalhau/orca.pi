import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { arrive, wentIn } from "../../../src/core/answers/api.ts";
import { HeldResults } from "../../../src/session/agents/results.ts";

afterEach(wentIn);

const session = () => {
  const state = { idle: true };
  const ctx = { isIdle: () => state.idle } as unknown as ExtensionContext;
  const failed = vi.fn();
  // Each begins a turn, as Pi does at once.
  const send = vi.fn((_message: { content: unknown }) => {
    state.idle = false;
  });
  const results = new HeldResults(send);
  const add = (content: string, message = async () => said(content)) =>
    results.add({ ctx, message, failed });
  const told = () => send.mock.calls.map(([{ content }]) => content);
  return { state, results, send, failed, add, told };
};
const said = (content: string) => ({
  customType: "test",
  content,
  display: true,
  details: undefined,
});
/** Longer than a result waits before it looks again. */
const looks = () => new Promise((resolve) => setTimeout(resolve, 130));

it("tells each result in a turn of its own once the session is idle, in order", async () => {
  const s = session();
  s.state.idle = false;
  s.add("one");
  s.add("moot", async () => undefined as never);
  s.add("two");
  await looks();
  expect(s.told()).toEqual([]);
  s.state.idle = true;
  await looks();
  expect(s.told()).toEqual(["one"]);
  s.state.idle = true;
  await looks();
  expect(s.told()).toEqual(["one", "two"]);
});

it("counts one as pending until its turn began, or came to nothing", async () => {
  const s = session();
  const pending = () => s.results.pending.length;
  s.add("one");
  s.add("two");
  expect(pending()).toBe(2);
  await looks();
  expect([s.told(), pending()]).toEqual([["one"], 2]);
  s.results.begun();
  expect(pending()).toBe(1);
  s.state.idle = true;
  await looks();
  expect([s.told(), pending()]).toEqual([["one", "two"], 1]);
  // Pi began no turn over it.
  s.state.idle = true;
  expect(pending()).toBe(0);
});

it("holds one that a run came before, and words it anew after that", async () => {
  const s = session();
  let made = 0;
  s.add("", async () => {
    made += 1;
    if (made === 1) s.state.idle = false;
    return said(`as of ${made}`);
  });
  await looks();
  expect([made, s.told()]).toEqual([1, []]);
  s.state.idle = true;
  await looks();
  expect(s.told()).toEqual(["as of 2"]);
});

it("says what could not be told and goes on, and tells nothing once cleared", async () => {
  const s = session();
  const gone = new Error("gone");
  s.add("", () => Promise.reject(gone));
  s.add("next");
  await looks();
  expect(s.failed.mock.calls).toEqual([[gone]]);
  expect(s.told()).toEqual(["next"]);
  s.add("held");
  s.results.clear();
  s.state.idle = true;
  let made = () => {};
  s.add(
    "late",
    () =>
      new Promise((resolve) => {
        made = () => resolve(said("late"));
      }),
  );
  s.results.clear();
  made();
  await looks();
  expect(s.told()).toEqual(["next"]);
});

it("never comes between what the user sent and its run, though Pi is idle until that begins", async () => {
  const s = session();
  s.add("one", async () => {
    // Sent while this one was being worded.
    if (s.told().length === 0) arrive("go", "interactive");
    return said("one");
  });
  await looks();
  await looks();
  expect(s.told()).toEqual([]);
  s.state.idle = false;
  wentIn();
  await looks();
  expect(s.told()).toEqual([]);
  s.state.idle = true;
  s.results.clear();
  arrive("again", "interactive");
  s.add("two");
  await looks();
  expect(s.told()).toEqual([]);
  wentIn();
  await looks();
  expect(s.told()).toEqual(["two"]);
});
