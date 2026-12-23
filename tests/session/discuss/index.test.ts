import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statusColor } from "../../../src/core/footer/status.ts";
import { DISCUSS_NOTE } from "../../../src/session/discuss/api.ts";
import wireDiscuss from "../../../src/session/discuss/index.ts";
import { type PiSession, startPi } from "./fixture.ts";

let root: string;
let pi: PiSession;
beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "discuss-")));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  pi = await startPi({ cwd, wire: wireDiscuss });
});
afterEach(async () => {
  expect(pi.errors).toEqual([]);
  await pi.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

const ok = () => fauxAssistantMessage("ok");
const say = async (text: string) => {
  pi.script(ok());
  await pi.say(text);
};
/** The user messages the model has, as it gets them. */
const heard = () =>
  (
    JSON.parse(pi.requests.at(-1) ?? "[]") as {
      role: string;
      content: { text: string }[];
    }[]
  ).flatMap((m) => (m.role === "user" ? m.content.map((c) => c.text) : []));
const noted = (text: string) => `${text}\n\n${DISCUSS_NOTE}`;
const status = () =>
  pi.ui.setStatus.mock.calls.findLast(([key]) => key === "discuss")?.[1];

describe("/discuss", () => {
  it("puts the note under each message until it is turned off, and shows in the footer", async () => {
    await say("one");
    await pi.say("/discuss");
    expect(status()).toBe("◆ discussing");
    expect(statusColor("discuss", "")).toBe("warning");
    await say("two");
    await say("three");
    await pi.say("/discuss off");
    expect(status()).toBeUndefined();
    await say("four");
    expect(heard()).toEqual(["one", noted("two"), noted("three"), "four"]);
  });

  it("reaches what is sent while the model works, and stops nothing", async () => {
    pi.script(
      async () => {
        await pi.say("/discuss");
        await pi.session.steer("steered");
        await pi.session.prompt("over RPC", {
          source: "rpc",
          streamingBehavior: "followUp",
        });
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "new.txt", content: "x" }),
        ]);
      },
      ok(),
      ok(),
    );
    await pi.say("write it");
    expect(heard()).toEqual(["write it", noted("steered"), noted("over RPC")]);
    expect(fs.existsSync(path.join(root, "project", "new.txt"))).toBe(true);
  });

  it("leaves alone a slash line, an extension's message, a hub's, and one that has the note", async () => {
    await pi.say("/discuss");
    const lines = ["/skill:none", "\0orca.pi/hub e30=", noted("taken back")];
    for (const line of lines) await say(line);
    pi.script(ok());
    pi.api.sendUserMessage("an extension's");
    await expect.poll(() => heard().at(-1)).toBe("an extension's");
    await pi.session.waitForIdle();
    expect(heard()).toEqual([...lines, "an extension's"]);
  });

  it("shows the chat what was typed", () => {
    const [transform] = pi.session.extensionRunner.getMarkdownTransformers();
    const drawn = (messageType: "user" | "assistant") =>
      transform?.(noted("typed"), {
        messageType,
        isStreaming: false,
        availableWidth: 80,
      });
    expect(drawn("user")).toBe("typed");
    expect(drawn("assistant")).toBe(noted("typed"));
  });

  it("lasts over a reload and a resume, and is the session's own", async () => {
    await pi.say("/discuss");
    await say("one");
    await pi.session.reload();
    expect(status()).toBe("◆ discussing");
    await say("two");
    expect(heard().at(-1)).toBe(noted("two"));
    const file = pi.session.sessionFile as string;
    await pi.runtime.newSession();
    expect(status()).toBeUndefined();
    await say("three");
    expect(heard()).toEqual(["three"]);
    await pi.runtime.switchSession(file);
    expect(status()).toBe("◆ discussing");
    await pi.say("/discuss off");
    await pi.session.reload();
    expect(status()).toBeUndefined();
  });
});
