import * as fs from "node:fs";
import * as path from "node:path";
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type MessageRenderer,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireOwnership } from "../../../core/execution/api.ts";
import { FeatureController } from "../../../workflows/feature/controller.ts";
import wireFeature from "../../../workflows/feature/index.ts";
import { validateModels } from "../../../workflows/feature/runtime.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../workflows/feature/stage-runner.ts";
import {
  approveBrief,
  briefDigest,
  briefs,
  event,
  reserveRun,
  saveDraft,
} from "../../../workflows/feature/store.ts";
import { approvalUI, content, fixture, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
type ToolRenderContext = Parameters<
  NonNullable<ToolDefinition["renderResult"]>
>[3];
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;

function expectSummary(
  tool: ToolDefinition | undefined,
  output: Awaited<ReturnType<ToolDefinition["execute"]>>,
  expected: string,
  isError = false,
) {
  // Persisted results should render just as compactly when revisiting a session.
  const saved = JSON.parse(JSON.stringify(output));
  for (const expanded of [false, true]) {
    const rendered = tool?.renderResult?.(
      saved,
      { expanded, isPartial: false },
      theme,
      { isError } as ToolRenderContext,
    );
    expect(
      rendered
        ?.render(200)
        .map((line) => line.trimEnd())
        .join("\n"),
    ).toBe(expected);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
async function harness(agent: StageRunner) {
  const f = await fixture();
  cleanups.push(f.bare.cleanup);
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
  >();
  const hooks = new Map<string, () => Promise<void>>();
  const sendUserMessage = vi.fn();
  const sendMessage = vi.fn();
  const renderers = new Map<string, MessageRenderer>();
  const pi = {
    ...f.pi,
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (
      name: string,
      command: Parameters<ExtensionAPI["registerCommand"]>[1],
    ) => commands.set(name, command),
    on: (event: string, handler: () => Promise<void>) =>
      hooks.set(event, handler),
    sendUserMessage,
    sendMessage,
    registerMessageRenderer: (name: string, renderer: MessageRenderer) =>
      renderers.set(name, renderer),
  } as unknown as ExtensionAPI;
  wireFeature(pi, { agent });
  const call = async (name: string, params: unknown) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool.execute("test", params, undefined, undefined, f.ctx);
  };
  return {
    ...f,
    call,
    commands,
    sendUserMessage,
    sendMessage,
    renderers,
    tools,
    stop: () => hooks.get("session_shutdown")?.(),
  };
}

describe("feature conversation tools", () => {
  it("renders concise actions while preserving model data, errors, and pending decisions", async () => {
    const h = await harness(vi.fn());
    try {
      for (const tool of h.tools.values()) {
        const call = tool.renderCall?.(
          { runId: h.manifest.id, content },
          theme,
          {} as ToolRenderContext,
        );
        expect(call).toBeDefined();
        expect(call?.render(200).join("\n")).not.toContain(h.manifest.id);
        expectSummary(
          tool,
          {
            content: [{ type: "text", text: "Brief revision changed" }],
            details: {},
          },
          "Brief revision changed",
          true,
        );
      }
      const discovery = await h.call("feature_discover", {});
      expectSummary(
        h.tools.get("feature_discover"),
        discovery,
        "Found 1 runs · 1 briefs",
      );
      expect(discovery.content[0]).toMatchObject({
        text: expect.stringContaining(h.manifest.directory),
      });
      const draft = await h.call("feature_save_draft", { content });
      expectSummary(
        h.tools.get("feature_save_draft"),
        draft,
        "Feature draft saved · revision 1",
      );
      event(h.manifest.directory, "resolution-required", {
        id: "spec-0",
        phase: "Specification",
        reason: "Missing coverage",
        file: "resolution.md",
      });
      const status = await h.call("feature_run", {
        runId: h.manifest.id,
        action: "status",
      });
      expectSummary(
        h.tools.get("feature_run"),
        status,
        "Feature needs your input · Setup\nMissing coverage",
      );
      h.ctx.ui.custom = approvalUI((component) =>
        component.handleInput?.("\r"),
      );
      const brief = JSON.parse((draft.content[0] as { text: string }).text);
      const declined = await h.call("feature_approve", {
        briefId: brief.id,
        revision: brief.revision,
        action: "queue",
      });
      expectSummary(
        h.tools.get("feature_approve"),
        declined,
        "Approval declined · brief remains a draft",
      );
    } finally {
      await h.stop();
    }
  });
  it.each(["", "A separate idea\n/skill:unrelated"])(
    "injects instructions and fresh repository data for request %j without starting work",
    async (request) => {
      const agent = vi.fn(async () => {
        throw new Error("Unexpected agent");
      });
      const h = await harness(agent);
      const ui = vi.spyOn(h.ctx.ui, "custom");
      const start = vi.spyOn(FeatureController.prototype, "start");
      try {
        const draft = saveDraft(h.repo, { ...content, title: "Finished run" });
        const brief = approveBrief(h.repo, draft.id, briefDigest(draft));
        const finished = reserveRun(
          h.repo,
          brief,
          { ...options(), slug: "finished-run" },
          h.manifest.baseCommit,
        );
        event(finished.directory, "terminal", {
          status: "complete",
          commit: finished.baseCommit,
          report: "report.md",
        });
        const pendingDraft = saveDraft(h.repo, {
          ...content,
          title: "Saved idea",
        });
        for (const state of [
          "interrupted",
          "awaiting-resolution",
          "blocked",
          "complete",
        ]) {
          if (state === "awaiting-resolution")
            event(h.manifest.directory, "resolution-required", {
              id: "spec-0",
              phase: "Specification",
              reason: "Missing coverage",
              file: "resolution.md",
            });
          if (state === "blocked" || state === "complete") {
            event(h.manifest.directory, "phase", { phase: "Specification" });
            event(h.manifest.directory, "terminal", {
              status: state,
              commit: h.manifest.baseCommit,
              report: "report.md",
            });
          }
          await h.commands
            .get("feature")
            ?.handler(request, h.ctx as ExtensionCommandContext);
          const [message, sendOptions] = h.sendMessage.mock.lastCall ?? [];
          expect(sendOptions).toEqual({
            triggerTurn: true,
            deliverAs: "followUp",
          });
          expect(message.display).toBe(true);
          const prompt = message.content;
          const storedMessage = {
            ...message,
            role: "custom" as const,
            timestamp: 0,
          };
          expect(convertToLlm([storedMessage])[0].content).toEqual([
            { type: "text", text: prompt },
          ]);
          for (const expanded of [false, true]) {
            const component = h.renderers.get(message.customType)?.(
              storedMessage,
              { expanded, outputPad: 1 },
              { fg: (_color: string, text: string) => text } as Theme,
            );
            const lines = component?.render(120);
            expect(lines).toHaveLength(1);
            expect(lines?.[0]).toContain(
              "Feature context loaded · 2 runs · 3 briefs",
            );
            expect(lines?.[0]).not.toContain("# Feature conversation");
            expect(lines?.[0]).not.toContain(h.manifest.id);
          }
          const [instructions, json] = prompt.split(
            "## Current request and repository snapshot\n\n",
          );
          expect(instructions.trim()).toBe(
            fs
              .readFileSync(
                new URL(
                  "../../../workflows/feature/conversation.md",
                  import.meta.url,
                ),
                "utf8",
              )
              .trim(),
          );
          const snapshot = JSON.parse(json);
          expect(snapshot.request).toBe(request);
          expect(snapshot.repository).toEqual(h.repo);
          expect(snapshot.runs).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: h.manifest.id,
                status: ["blocked", "complete"].includes(state)
                  ? "finished"
                  : state,
                owned: false,
              }),
              expect.objectContaining({
                id: finished.id,
                outcome: expect.objectContaining({ status: "complete" }),
              }),
            ]),
          );
          expect(snapshot.briefs).toContainEqual(
            expect.objectContaining({ id: pendingDraft.id, status: "draft" }),
          );
          expect(snapshot.defaults).toMatchObject({ concurrency: 2 });
        }
        expect(ui).not.toHaveBeenCalled();
        expect(h.sendUserMessage).not.toHaveBeenCalled();
        expect(agent).not.toHaveBeenCalled();
        expect(start).not.toHaveBeenCalled();
      } finally {
        await h.stop();
      }
    },
  );
  it("continues the selected run with its saved manifest through the controller", async () => {
    const h = await harness(
      vi.fn(async () => {
        throw new Error("Unexpected agent");
      }),
    );
    const start = vi
      .spyOn(FeatureController.prototype, "start")
      .mockReturnValue({ manifest: h.manifest } as ReturnType<
        FeatureController["start"]
      >);
    try {
      const output = await h.call("feature_run", {
        runId: h.manifest.id,
        action: "continue",
      });
      expect(output.content[0]).toMatchObject({
        text: expect.stringContaining(h.manifest.id),
      });
      expectSummary(h.tools.get("feature_run"), output, "Feature run started");
      expect(start).toHaveBeenCalledWith(h.ctx, h.repo, h.manifest);
      start.mockClear();
      await expect(
        h.call("feature_run", { runId: "unknown-run", action: "continue" }),
      ).rejects.toThrow("Unknown reserved run");
      expect(start).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it("rechecks ownership after the injected snapshot and exposes current status and cancellation", async () => {
    const h = await harness(
      vi.fn(async () => {
        throw new Error("Unexpected agent");
      }),
    );
    let owner: ReturnType<typeof acquireOwnership> | undefined;
    try {
      await h.commands
        .get("feature")
        ?.handler("", h.ctx as ExtensionCommandContext);
      owner = acquireOwnership(path.join(h.manifest.directory, "owner"));
      await expect(
        h.call("feature_run", { runId: h.manifest.id, action: "continue" }),
      ).rejects.toThrow("ownership exists");
      const status = await h.call("feature_run", {
        runId: h.manifest.id,
        action: "status",
      });
      expect(status.content[0]).toMatchObject({
        text: expect.stringContaining('"owned": true'),
      });
      const cancellation = await h.call("feature_run", {
        runId: h.manifest.id,
        action: "cancel",
      });
      expect(cancellation.content[0]).toMatchObject({
        text: expect.stringContaining("Cancellation requested"),
      });
      expectSummary(
        h.tools.get("feature_run"),
        cancellation,
        "Cancellation requested; awaiting owner acknowledgment and drain",
      );
      expect(fs.existsSync(path.join(h.manifest.directory, "owner"))).toBe(
        true,
      );
    } finally {
      owner?.release();
      await h.stop();
    }
  });
  it("queues through human approval without running any agents", async () => {
    const agent = vi.fn(async () => {
      throw new Error("Unexpected agent");
    });
    const h = await harness(agent);
    try {
      const draft = saveDraft(h.repo, content);
      const confirm = vi.spyOn(h.ctx.ui, "custom");
      const output = await h.call("feature_approve", {
        briefId: draft.id,
        revision: draft.revision,
        action: "queue",
      });
      expectSummary(
        h.tools.get("feature_approve"),
        output,
        "Feature brief queued",
      );
      expect(confirm).toHaveBeenCalledOnce();
      expect(agent).not.toHaveBeenCalled();
      const found = briefs(h.repo).find((b) => b.id === draft.id);
      expect(found?.approval).toBeDefined();
      expect(found?.reservation).toBeUndefined();
      await h.call("feature_approve", {
        briefId: draft.id,
        revision: draft.revision,
        action: "queue",
      });
      expect(confirm).toHaveBeenCalledOnce();
    } finally {
      await h.stop();
    }
  });
  it("rejects a revision changed while the human approval dialog was open", async () => {
    const agent = vi.fn(async () => {
      throw new Error("Unexpected agent");
    });
    const h = await harness(agent);
    try {
      const draft = saveDraft(h.repo, content);
      h.ctx.ui.custom = approvalUI((component) => {
        saveDraft(
          h.repo,
          { ...content, title: "Changed" },
          { id: draft.id, revision: draft.revision },
        );
        component.handleInput?.("\t");
        component.handleInput?.("\r");
      });
      await expect(
        h.call("feature_approve", {
          briefId: draft.id,
          revision: draft.revision,
          action: "queue",
        }),
      ).rejects.toThrow("revision changed");
      expect(agent).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });
  it.each([true, false])(
    "persists an interview draft after research success=%s",
    async (succeeds) => {
      const agent: StageRunner = async <T extends TSchema>(
        request: AgentRequest<T>,
      ): Promise<Static<T>> => {
        expect(request.options.tools).toEqual(["read", "grep", "find", "ls"]);
        expect(request.options.noExtensions).toBe(true);
        if (!succeeds) throw new Error("research unavailable");
        return {
          currentBehavior: "Current behavior",
          decisions: [],
          tensions: ["Design choice"],
          unknowns: [],
        } as Static<T>;
      };
      const h = await harness(agent);
      try {
        const output = await h.call("feature_research", {
          idea: "A new feature",
          baseRef: "main",
        });
        expect(output.content[0]).toMatchObject({ type: "text" });
        expectSummary(
          h.tools.get("feature_research"),
          output,
          succeeds
            ? "Feature research completed · draft saved"
            : "Feature research unavailable · draft saved; continue from your intent",
        );
        const draft = briefs(h.repo).find(
          (b) => b.content.title === "A new feature",
        );
        expect(draft?.research?.status).toBe(succeeds ? "completed" : "failed");
        expect(draft?.research?.commit).toMatch(/^[a-f0-9]{40}$/);
        expect(draft?.approval).toBeUndefined();
        expect(fs.existsSync(path.join(h.bare.main, ".pi"))).toBe(false);
      } finally {
        await h.stop();
      }
    },
    15000,
  );
  it("refuses unavailable pinned reviewers without substitution", async () => {
    const h = await harness(
      vi.fn(async () => {
        throw new Error("Unexpected agent");
      }),
    );
    try {
      const selected = options();
      selected.models.review = { model: "missing/reviewer", thinking: "high" };
      h.ctx.modelRegistry = {
        getAvailable: () => [{ provider: "fake", id: "model" }],
        getApiKeyAndHeaders: async () => ({ ok: true }),
      } as unknown as typeof h.ctx.modelRegistry;
      await expect(
        validateModels(h.ctx, { options: selected }),
      ).rejects.toThrow("Unavailable pinned review model");
    } finally {
      await h.stop();
    }
  });
});
