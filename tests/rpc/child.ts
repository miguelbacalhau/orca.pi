import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import wireModal from "../../src/core/modal/index.ts";
import wireAgents from "../../src/session/agents/index.ts";
import wireDiscuss from "../../src/session/discuss/index.ts";
import wireOrigin from "../../src/session/origin/index.ts";
import wireWorktrees from "../../src/session/worktrees/index.ts";
import wireOrca from "../../src/workflows/orca/index.ts";
import { draft } from "../workflows/orca/objective-fixture.ts";

/**
 * The extension a real `pi --mode rpc` child loads under test: Orca as the
 * root entry wires it, which takes no scripted agents, and a scripted model. A prompt
 * that is a JSON list of `[tool, arguments]` pairs makes the model call
 * those tools in one turn; it answers anything else, and every result, with
 * `ok`. Not a test file.
 */
export default function child(pi: ExtensionAPI): void {
  /** Once Orca has shut down: when a draft ends. */
  let close = () => {};
  const closing = new Promise<void>((resolve) => {
    close = resolve;
  });
  const agent = (async (request: { stage: string }) => {
    if (request.stage === "drafter") {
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
  wireDiscuss(pi);
  wireWorktrees(pi);
  wireAgents(pi);
  wireOrigin(pi);
  wireOrca(pi, { agent });
  wireModal(pi);
  // Another extension that takes its time to shut down, in which a draft ends.
  pi.on("session_shutdown", async () => {
    close();
    await new Promise((resolve) => setTimeout(resolve, 100));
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
      const last = context.messages.at(-1);
      const text =
        last?.role !== "user"
          ? ""
          : typeof last.content === "string"
            ? last.content
            : last.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("");
      faux.setResponses([
        fauxAssistantMessage(
          text.startsWith("[[")
            ? (
                JSON.parse(text) as [
                  string,
                  Parameters<typeof fauxToolCall>[1],
                ][]
              ).map(([name, args]) => fauxToolCall(name, args))
            : "ok",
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
