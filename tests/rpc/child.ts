import { fileURLToPath } from "node:url";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { currentExecutionScope } from "../../src/core/execution/api.ts";
import wireModal from "../../src/core/modal/index.ts";
import wireAgents from "../../src/session/agents/index.ts";
import wireDiscuss from "../../src/session/discuss/index.ts";
import wireOrigin from "../../src/session/origin/index.ts";
import wireWorktrees from "../../src/session/worktrees/index.ts";
import wireOrca from "../../src/workflows/orca/index.ts";
import { objectiveHost } from "../../src/workflows/orca/objective-host.ts";
import { repository } from "../../src/workflows/orca/store.ts";
import { draft } from "../workflows/orca/objective-fixture.ts";

/** This file, which the sessions a hub under test hosts load too. */
const entry = fileURLToPath(import.meta.url);

/**
 * The extension a real `pi --mode rpc` child loads under test: Orca as the
 * root entry wires it, which takes no scripted agents, and a scripted model. A prompt
 * that is a JSON list of `[tool, arguments]` pairs makes the model call
 * those tools in one turn; it answers anything else, and every result, with
 * `ok`. An implementer never answers: its build goes on until it is stopped.
 * Not a test file.
 */
export default function child(pi: ExtensionAPI): void {
  /** Once Orca has shut down: when a draft ends. */
  let close = () => {};
  let drafting = false;
  const closing = new Promise<void>((resolve) => {
    close = resolve;
  });
  const agent = (async (request: { stage: string }) => {
    if (request.stage === "drafter") {
      drafting = true;
      await closing;
      return { title: "A late title" };
    }
    return request.stage === "planner"
      ? draft()
      : request.stage === "reconcile"
        ? { findings: [] }
        : {
            currentBehavior: "None",
            decisions: [],
            tensions: [],
            unknowns: [],
          };
  }) as NonNullable<NonNullable<Parameters<typeof wireOrca>[1]>["agent"]>;
  agent.open = () => ({
    id: "stuck",
    ended: false,
    send: () =>
      new Promise((_resolve, reject) => {
        const signal = currentExecutionScope()?.signal;
        // Stopped before it got here, it hears of no abort any more.
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
    close: async () => {},
  });
  wireDiscuss(pi);
  wireWorktrees(pi);
  wireAgents(pi);
  wireOrigin(pi);
  wireOrca(pi, { agent });
  wireModal(pi);
  // Another extension that takes its time to shut down, in which a draft ends.
  pi.on("session_shutdown", async () => {
    close();
    // Longer than the end of the draft takes on a busy machine.
    await new Promise((resolve) => setTimeout(resolve, drafting ? 1000 : 100));
  });

  // What a hub does with its host, until it has a screen for it.
  pi.registerCommand("host", {
    handler: async (args, ctx) => {
      const [op, key, ...words] = args.split(" ") as [string, string];
      const host = objectiveHost();
      const repo = await repository(pi, ctx.cwd);
      if (op === "open") {
        const session = host.open({
          repo,
          key,
          entry,
          hub: ctx.cwd,
          pi: process.argv[1],
        });
        await session.ready;
      } else if (op === "listen")
        host.listen(({ type }) => ctx.ui.notify(`heard ${type}`));
      else if (op === "user")
        await host.get(repo, key)?.fromUser(words.join(" ") || "Hello");
      ctx.ui.notify(
        JSON.stringify(
          host.all().map(({ key, generation, state }) => ({
            key,
            generation,
            state: state.name,
          })),
        ),
      );
    },
  });
  // Reloads as soon as Pi lets it.
  pi.registerCommand("again", {
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      await ctx.reload();
    },
  });
  pi.registerCommand("boom", {
    handler: async () => {
      throw new Error("It broke");
    },
  });

  // A tool that makes a nested call and ends without waiting for it.
  pi.registerTool({
    name: "detach",
    label: "Detach",
    description: "Call a tool and do not wait",
    parameters: Type.Object({ tool: Type.String(), args: Type.Any() }),
    execute: async (_id, { tool, args }, _signal, _update, ctx) => {
      void ctx.executeTool(tool, args);
      return { content: [{ type: "text", text: "detached" }], details: {} };
    },
  });

  /** Whether the next reply is cut: a call to `cut` beside the others asks for it. */
  let cutNext = false;
  const faux = createFauxCore({
    provider: "faux",
    api: "faux",
    models: [{ id: "scripted", name: "Scripted" }],
  });
  pi.registerProvider("faux", {
    baseUrl: "http://faux.invalid",
    apiKey: "faux",
    api: "faux",
    streamSimple: (model, context, options) => {
      // What was said since the last reply: context may ride along with it.
      const { messages } = context;
      const since = messages.findLastIndex((m) => m.role === "assistant") + 1;
      const text = messages
        .slice(since)
        .map((message) =>
          message.role !== "user"
            ? ""
            : typeof message.content === "string"
              ? message.content
              : message.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join(""),
        )
        // A message of the hub's says so first.
        .map((said) => said.replace(/^Message from the hub.*\n\n/, ""))
        .find((said) => said.startsWith("[["));
      const calls: [string, Parameters<typeof fauxToolCall>[1]][] =
        text === undefined ? [] : JSON.parse(text);
      const cut = cutNext && calls.length === 0;
      if (calls.length > 0) cutNext = calls.some(([name]) => name === "cut");
      else cutNext = false;
      faux.setResponses([
        fauxAssistantMessage(
          calls.length > 0
            ? calls
                .filter(([name]) => name !== "cut")
                .map(([name, args]) => fauxToolCall(name, args))
            : "ok",
          cut ? { stopReason: "length" } : {},
        ),
      ]);
      return faux.streamSimple(model, context, options);
    },
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000000,
        maxTokens: 8000,
      },
    ],
  });
}
