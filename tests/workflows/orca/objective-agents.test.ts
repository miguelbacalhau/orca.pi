import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../src/core/execution/api.ts";
import {
  createRecording,
  type RecordingWriter,
} from "../../../src/core/subagents/recording.ts";
import {
  LOOK_MS,
  objectiveAgents,
} from "../../../src/workflows/orca/objective-agents.ts";
import { sessionLock } from "../../../src/workflows/orca/objective-owner.ts";
import { journal } from "../../../src/workflows/orca/objective-store.ts";
import { type HostFixture, hostFixture } from "./host-fixture.ts";

let f: HostFixture;
let logs: string;
beforeAll(async () => {
  f = await hostFixture();
  logs = fs.mkdtempSync(path.join(os.tmpdir(), "objective-agents-"));
}, 60_000);
afterAll(async () => {
  fs.rmSync(logs, { recursive: true, force: true });
  await f.cleanup();
});
afterEach(() => vi.useRealTimers());

/** An agent the session of `key` spawned, as its own process records it. */
function spawned(key: string, agent: string, at?: Date): RecordingWriter {
  const writer = createRecording(
    logs,
    { agent, description: "", harness: "pi", cwd: f.bare.main },
    at ? () => at : undefined,
  );
  journal(f.repo, key, "agent", {
    sessionId: writer.id,
    name: agent,
    stage: "research",
  });
  return writer;
}
const say = (writer: RecordingWriter, text: string) =>
  writer.write({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
  });

it("lists what an objective's session spawned, live from the recordings", async () => {
  const key = await f.objective("Watch the agents");
  const old = spawned(key, "before", new Date(Date.now() - 60_000));
  const owner = acquireOwnership(sessionLock(f.repo, key));
  const source = objectiveAgents(f.repo, key, () => logs);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const heard = vi.fn();
  const stop = source.subscribe("", heard);
  // One of a Pi that had it before is not this session's.
  expect(source.liveAgents("")).toEqual([]);

  const scout = spawned(key, "scout");
  vi.advanceTimersByTime(LOOK_MS);
  expect(heard).toHaveBeenCalledOnce();
  const [agent] = source.liveAgents("");
  expect(agent).toMatchObject({ name: "scout", status: "running" });

  // What it says is read only while someone looks at it.
  say(scout, "one");
  vi.advanceTimersByTime(LOOK_MS);
  expect(heard).toHaveBeenCalledOnce();
  const release = source.retain(scout.id);
  expect(agent?.transcript.entries).toHaveLength(1);
  say(scout, "two");
  vi.advanceTimersByTime(LOOK_MS);
  expect(heard).toHaveBeenCalledTimes(2);
  expect(agent?.transcript.entries).toHaveLength(2);

  // A running one cannot be dismissed; an ended one stays away.
  source.dismiss(scout.id);
  expect(source.liveAgents("")).toHaveLength(1);
  scout.end({ status: "completed", exitCode: 0 });
  vi.advanceTimersByTime(LOOK_MS);
  expect(source.liveAgents("")[0]).toMatchObject({
    status: "completed",
    endedAt: expect.any(Number),
  });
  release();
  source.dismiss(scout.id);
  vi.advanceTimersByTime(LOOK_MS);
  expect(source.liveAgents("")).toEqual([]);

  stop();
  const count = heard.mock.calls.length;
  const late = spawned(key, "late");
  vi.advanceTimersByTime(LOOK_MS * 3);
  expect(heard).toHaveBeenCalledTimes(count);
  late.end({ status: "aborted", exitCode: null });
  old.end({ status: "aborted", exitCode: null });
  owner.release();
});
