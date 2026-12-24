import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AgentSession,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as modal from "../../../src/core/modal/api.ts";
import { CheckDecisions } from "../../../src/workflows/orca/decisions.ts";
import { events } from "../../../src/workflows/orca/store.ts";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of directories.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orca-decision-"));
  directories.push(directory);
  const ctx = {
    ui: { notify: vi.fn() },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "session" },
  } as unknown as ExtensionContext;
  const sendMessage = vi.fn();
  const decisions = new CheckDecisions({ sendMessage });
  const controller = new AbortController();
  const request = {
    ctx,
    directory,
    signal: controller.signal,
    live: () => true,
    validate: vi.fn(async () => {}),
    question: {
      objective: "objective",
      phase: "P1",
      step: "round-1",
      remaining: 3,
      failures: [{ id: "lint", ok: false, detail: "bad" }],
      candidate: { head: "parent", tree: "tree", bytes: "bytes" },
    },
  };
  const reply = () => ({
    id: decisions.pending("objective")?.id ?? "",
    action: "repair" as const,
    reason: "Fix the import",
  });
  return { ctx, request, controller, decisions, reply, sendMessage };
}
describe("failed check decisions", () => {
  it("exposes the same pending choice after compaction and replays the durable choice after a crash", async () => {
    const { decisions, sendMessage, request, ctx, reply } = fixture();
    const answer = decisions.choose(request);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true });
    const saved = reply();
    expect(JSON.stringify(decisions.pending("objective"))).toContain(saved.id);
    await expect(decisions.reply(ctx, "other", saved)).rejects.toThrow(/stale/);
    await expect(
      decisions.reply(ctx, "objective", {
        ...saved,
        action: "accept" as never,
      }),
    ).rejects.toThrow(/Invalid/);
    await decisions.reply(ctx, "objective", saved);
    await expect(answer).resolves.toEqual(saved);
    await expect(decisions.reply(ctx, "objective", saved)).rejects.toThrow(
      /stale/,
    );
    const replaced = new CheckDecisions({ sendMessage });
    await expect(replaced.choose(request)).resolves.toEqual(saved);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(events(request.directory).map((e) => e.type)).toEqual([
      "check-question",
      "check-choice",
    ]);
  });
  it("shows the model a check's long output cut, and journals it whole", async () => {
    const { decisions, sendMessage, request, ctx, reply } = fixture();
    const detail = `${"passed a case\n".repeat(60_000)}✕ saves a draft\n${"passed a case\n".repeat(60_000)}`;
    request.question.failures = [{ id: "lint", ok: false, detail }];
    const answer = decisions.choose(request);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    const { content } = sendMessage.mock.calls[0][0];
    expect(content.length).toBeLessThan(4000);
    expect(content).toContain("✕ saves a draft");
    expect(content).toMatch(/\[… \d+ characters left out …\]/);
    const [shown] = decisions.pending("objective")?.failures ?? [];
    expect(shown.detail.length).toBeLessThanOrEqual(8000);
    expect(shown.detail).toContain("\n✕ saves a draft\n");
    expect(shown.detail).toMatch(/\[… \d+ characters left out …\]/);
    expect(events(request.directory)[0].data).toMatchObject({
      failures: [{ id: "lint", detail }],
    });
    await decisions.reply(ctx, "objective", reply());
    await answer;
  });
  it("refuses a stale candidate before journaling, and cancellation expires pending replies", async () => {
    const { decisions, sendMessage, request, ctx, reply, controller } =
      fixture();
    const answer = decisions.choose(request);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    const saved = reply();
    request.validate.mockRejectedValueOnce(new Error("tree changed"));
    await expect(decisions.reply(ctx, "objective", saved)).rejects.toThrow(
      /tree changed/,
    );
    controller.abort();
    await expect(answer).rejects.toThrow(/paused/);
    await expect(decisions.reply(ctx, "objective", saved)).rejects.toThrow(
      /stale/,
    );
    expect(events(request.directory)).toHaveLength(1);
  });
  it("suppresses wake-ups for a picker, replacement, streaming, or exhausted budget", async () => {
    const { decisions, sendMessage, request } = fixture();
    await expect(
      decisions.choose({ ...request, live: () => false }),
    ).rejects.toThrow(/paused/);
    await expect(
      decisions.choose({
        ...request,
        question: { ...request.question, remaining: 0 },
      }),
    ).rejects.toThrow(/paused/);
    vi.spyOn(modal, "pickPending").mockReturnValueOnce(true);
    await expect(decisions.choose(request)).rejects.toThrow(/paused/);
    request.ctx.isIdle = () => false;
    await expect(decisions.choose(request)).rejects.toThrow(/paused/);
    expect(sendMessage).not.toHaveBeenCalled();
  });
  it("leaves the decision to the user while a question is open over RPC, and wakes the conversation once it is not", async () => {
    const { decisions, sendMessage, request, controller } = fixture();
    let answer: (label: string) => void = () => {};
    const ctx = {
      mode: "rpc",
      ui: {
        setStatus: vi.fn(),
        select: () =>
          new Promise<string>((resolve) => {
            answer = resolve;
          }),
      },
    } as unknown as ExtensionContext;
    const open = modal.pick(ctx, {
      title: "Stop the loop?",
      choices: [{ label: "Now" }],
    });
    await expect(decisions.choose(request)).rejects.toThrow(/paused/);
    expect(sendMessage).not.toHaveBeenCalled();
    answer("Now");
    await open;
    const asked = decisions.choose(request);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    controller.abort();
    await expect(asked).rejects.toThrow(/paused/);
  });
  it("reuses the question identity after a failed dispatch, without recording an answer", async () => {
    const { decisions, sendMessage, request } = fixture();
    sendMessage.mockImplementation(() => {
      throw new Error("offline");
    });
    await expect(decisions.choose(request)).rejects.toThrow(/paused/);
    const resumed = new CheckDecisions({ sendMessage });
    const waiting = resumed.choose(request);
    await vi.waitFor(() => expect(resumed.pending("objective")).toBeDefined());
    expect(events(request.directory).map((e) => e.type)).toEqual([
      "check-question",
    ]);
    expect(sendMessage).toHaveBeenCalledOnce();
    resumed.cancel();
    await expect(waiting).rejects.toThrow(/paused/);
  });
  it("uses Pi's idle custom message dispatch while the executor waits", async () => {
    const { decisions, request, ctx, sendMessage, reply } = fixture();
    const start = vi.fn(async () => {
      await decisions.reply(ctx, "objective", reply());
    });
    const session = Object.create(AgentSession.prototype);
    session._isAgentRunActive = false;
    session._startRun = start;
    sendMessage.mockImplementation((message, options) =>
      session.sendCustomMessage(message, options),
    );
    await expect(decisions.choose(request)).resolves.toMatchObject({
      action: "repair",
    });
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        messageType: "custom",
        message: expect.objectContaining({ customType: "orca:decision" }),
      }),
    );
  });
});
