import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import wireFeature from "../../../workflows/feature/index.ts";
import { validateModels } from "../../../workflows/feature/runtime.ts";
import type {
  AgentRequest,
  StageRunner,
} from "../../../workflows/feature/stage-runner.ts";
import { briefs, saveDraft } from "../../../workflows/feature/store.ts";
import { approvalUI, content, fixture, options } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(async () => {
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
    stop: () => hooks.get("session_shutdown")?.(),
  };
}

describe("feature conversation tools", () => {
  it("queues through human approval without running any agents", async () => {
    const agent = vi.fn(async () => {
      throw new Error("Unexpected agent");
    });
    const h = await harness(agent);
    try {
      const draft = saveDraft(h.repo, content);
      const confirm = vi.spyOn(h.ctx.ui, "custom");
      await h.call("feature_approve", {
        briefId: draft.id,
        revision: draft.revision,
        action: "queue",
      });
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
  it("routes an explicit new idea directly into the skill", async () => {
    const h = await harness(
      vi.fn(async () => {
        throw new Error("Unexpected agent");
      }),
    );
    try {
      await h.commands
        .get("feature")
        ?.handler("A separate idea", h.ctx as ExtensionCommandContext);
      expect(h.sendUserMessage).toHaveBeenCalledWith(
        "/skill:feature A separate idea",
        { expandPromptTemplates: true, deliverAs: "followUp" },
      );
    } finally {
      await h.stop();
    }
  });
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
