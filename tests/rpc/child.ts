import { fileURLToPath } from "node:url";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import wireAnswers from "../../src/core/answers/index.ts";
import {
  currentExecutionScope,
  ExecutionScope,
  scopedExec,
} from "../../src/core/execution/api.ts";
import wireMentions from "../../src/core/mentions/index.ts";
import { confirm, input, pick, runCommand } from "../../src/core/modal/api.ts";
import wireModal from "../../src/core/modal/index.ts";
import { ensureLogRoot } from "../../src/session/agents/api.ts";
import wireAgents from "../../src/session/agents/index.ts";
import wireGitCommand from "../../src/session/git/index.ts";
import wireOrigin from "../../src/session/origin/index.ts";
import wireWorktrees from "../../src/session/worktrees/index.ts";
import wireOrca from "../../src/workflows/orca/index.ts";
import { objectiveHost } from "../../src/workflows/orca/objective-host.ts";
import { repository } from "../../src/workflows/orca/store.ts";
import { draft, phase } from "../workflows/orca/objective-fixture.ts";

/** This file, which the sessions a hub under test hosts load too. */
const entry = fileURLToPath(import.meta.url);

/**
 * The extension a real `pi --mode rpc` child loads under test: Orca as the
 * root entry wires it, which takes no scripted agents, and a scripted model. A prompt
 * that is a JSON list of `[tool, arguments]` pairs makes the model call
 * those tools in one turn; it answers anything else, and every result, with
 * `ok`; a pair named `fail` has that very reply fail. An implementer never answers: its build goes on until it is stopped.
 * Nor does a planner whose objective says "Plan for good"; one that says
 * "In three" gets three phases, and any other two.
 * `/owned <file>` starts an owned child that heeds no TERM and writes its pid
 * to the file. `/ask [objective]` is a command that asks a yes or no.
 * Not a test file.
 */
export default function child(pi: ExtensionAPI): void {
  /** Once Orca has shut down: when `/late` goes on. */
  let close = () => {};
  let late = false;
  /** Works until it is stopped. */
  const stuck = () =>
    new Promise<never>((_resolve, reject) => {
      const signal = currentExecutionScope()?.signal;
      // Stopped before it got here, it hears of no abort any more.
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  const closing = new Promise<void>((resolve) => {
    close = resolve;
  });
  const agent = (async (request: { stage: string; prompt: string }) => {
    if (
      request.stage === "planner" &&
      request.prompt.includes("Plan for good")
    ) {
      // Its snapshot is made: a stop finds no git at work.
      pi.appendEntry("stuck");
      return stuck();
    }
    return request.stage === "planner"
      ? request.prompt.includes("In three")
        ? draft([phase(1), phase(2), phase(3)])
        : draft()
      : request.stage === "plan-review"
        ? { findings: [] }
        : {
            currentBehavior: "None",
            decisions: [],
            tensions: [],
            unknowns: [],
            approaches: [],
          };
  }) as NonNullable<NonNullable<Parameters<typeof wireOrca>[1]>["agent"]>;
  agent.open = () => ({
    id: "stuck",
    ended: false,
    send: () => stuck(),
    close: async () => {},
  });
  wireAnswers(pi);
  wireMentions(pi);
  wireWorktrees(pi);
  wireGitCommand(pi);
  wireAgents(pi);
  wireOrigin(pi);
  wireOrca(pi, { agent });
  wireModal(pi);
  // Another extension that takes its time to shut down, in which `/late` goes on.
  pi.on("session_shutdown", async () => {
    close();
    // Longer than that takes on a busy machine.
    await new Promise((resolve) => setTimeout(resolve, late ? 1000 : 100));
  });
  // An owned child, behind the gate as a check or an agent is, that no TERM
  // ends, and that sleeps longer than a test may take.
  pi.registerCommand("owned", {
    handler: async (file, ctx) => {
      void scopedExec(new ExecutionScope())("/bin/sh", [
        "-c",
        `trap '' TERM; echo $$ > "$1"; sleep 600`,
        "owned",
        file,
      ]).catch(() => {});
      ctx.ui.notify("Owned");
    },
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
          logs: await ensureLogRoot(pi, ctx.cwd),
          pi: process.argv[1],
        });
        await session.ready;
      } else if (op === "listen")
        host.listen(({ type }) => ctx.ui.notify(`heard ${type}`));
      else if (op === "user")
        await host.get(repo, key)?.fromUser(words.join(" ") || "Hello");
      // A shell command of the session's user, which Pi gives a group of its own.
      else if (op === "bash")
        host
          .get(repo, key)
          ?.control("bash", { command: words.join(" ") })
          .catch(() => {});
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
  // Works until its session shuts down, and asks something then.
  pi.registerCommand("late", {
    handler: (_args, ctx) =>
      runCommand(ctx, async (ctx) => {
        ctx.ui.notify("Working…");
        late = true;
        await closing;
        await confirm(ctx, "Late", "Too late");
      }),
  });
  // A command that asks the user, as none of Orca's own does, and says what came of it.
  pi.registerCommand("ask", {
    handler: (objective, ctx) =>
      runCommand(ctx, async (ctx) => {
        const yes = await confirm(ctx, "Go on?", "A command asks", {
          ...(objective ? { objective } : {}),
        });
        ctx.ui.notify(yes ? "Went on" : "Stayed");
      }),
  });
  pi.registerCommand("boom", {
    handler: async () => {
      throw new Error("It broke");
    },
  });

  // A tool that asks the user: options to pick from, then their own words.
  pi.registerTool({
    name: "question",
    label: "question",
    description: "question",
    parameters: Type.Object({
      objective: Type.String(),
      question: Type.String(),
      options: Type.Array(
        Type.Object({
          label: Type.String(),
          description: Type.Optional(Type.String()),
        }),
      ),
    }),
    execute: async (
      _id,
      { objective, question, options },
      signal,
      _update,
      ctx,
    ) => {
      const picked = await pick(ctx, {
        objective,
        title: question,
        choices: [...options, { label: "Other…" }],
        signal,
      });
      const answer =
        picked === "Other…"
          ? await input(ctx, question, "your answer", { signal, objective })
          : picked;
      signal?.throwIfAborted();
      return {
        content: [{ type: "text", text: JSON.stringify({ answer }) }],
        details: {},
      };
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
        // Its first line: the user may write more under it, as an `@file`.
        text === undefined ? [] : JSON.parse(text.split("\n", 1)[0] as string);
      const cut = cutNext && calls.length === 0;
      if (calls.length > 0) cutNext = calls.some(([name]) => name === "cut");
      else cutNext = false;
      const fails = calls.some(([name]) => name === "fail");
      faux.setResponses([
        fauxAssistantMessage(
          calls.length > 0 && !fails
            ? calls
                .filter(([name]) => name !== "cut")
                .map(([name, args]) => fauxToolCall(name, args))
            : "ok",
          fails
            ? { stopReason: "error", errorMessage: "No credit" }
            : cut
              ? { stopReason: "length" }
              : {},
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
